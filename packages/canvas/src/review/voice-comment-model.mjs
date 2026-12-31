// @ts-check
import { withPageTokenHeaders } from '../lib/project-path.mjs';
import { VOICE_API } from './voice-api.mjs';
import { hasPersonalVoiceApiConfig, normalizeVoiceApiConfig } from '../workspace/preferences.mjs';
import { VOICE_CONFIRM_CANCEL_MS, VOICE_MIN_DURATION_MS, VOICE_WARN_DURATION_MS, isOpenAiCompatibleVoiceUrl } from './voice-audio.mjs';

export const VOICE_AUDIO_UNSUPPORTED_MESSAGE = '当前语音接口不支持直接传音频，请更换支持音频的模型接口或在 Safari 中使用';
export const VOICE_MODEL_DOWNLOADING_MESSAGE = '正在下载离线语音模型…';
export const VOICE_MODEL_DOWNLOAD_FAILED_MESSAGE = '离线语音模型下载失败';

export const INITIAL_VOICE_COMMENT_STATE = Object.freeze({
  phase: 'idle', id: null, captureId: null, // 'idle' | 'recording' | 'summarizing' | 'error'
  targetKind: 'new', // 'new' | 'reply'
  replyNoteId: null,
  sceneTabId: null,
  anchor: null,
  draftText: '',
  expanded: true,
  startedAt: 0,
  elapsedMs: 0,
  warned: false,
  confirmCancel: false,
  audioBlob: null,
  audioMime: '',
  companionTranscript: '',
  durationMs: 0,
  error: '',
  waitingForModel: false,
  createdAt: '',
});

/**
 * 判断当前会话是否具备发起语音评论的条件：
 * - 优先 AI 提炼（服务端或本机个人 API 已配置 + 浏览器支持录音）；
 * - 未配置 AI API 但本机离线高清模型已就绪时，走浏览器离线高清转写（保留原声附件）；
 * - 本机零配置时自动降级为浏览器原生听写（纯转文字兜底）；
 * - 公网评审台未配服务端语音时仍隐藏入口，不启用浏览器离线模型与原生听写。
 */
export function resolveVoiceAvailability(/** @type {any} */ {
  serverMode = 'local',
  voiceSummarizeEnabled = false,
  voiceApiConfig = null,
  recordingSupported = true,
  browserDictationSupported = false,
  browserSttState = 'not_installed',
} = {}) {
  const isPublicReview = serverMode === 'public-review';
  const hasServer = Boolean(voiceSummarizeEnabled);
  const hasPersonal = !isPublicReview && hasPersonalVoiceApiConfig(voiceApiConfig);
  const configured = hasServer || hasPersonal;
  // 公网评审台下服务端未配语音时直接隐藏语音入口；本机模式下始终保留入口并在点击时友好降级提示
  const visible = isPublicReview ? hasServer : true;

  if (configured) {
    const canRecord = Boolean(recordingSupported);
    return {
      visible,
      canRecord,
      configured: true,
      mode: canRecord ? 'ai-summarize' : 'unavailable',
      unavailableReason: canRecord ? '' : '当前浏览器不支持录音，已切换文本输入',
    };
  }

  if (!isPublicReview && browserSttState === 'ready' && recordingSupported) {
    return {
      visible,
      canRecord: true,
      configured: false,
      mode: 'browser-stt',
      unavailableReason: '',
    };
  }

  if (!isPublicReview && browserDictationSupported) {
    return {
      visible,
      canRecord: true,
      configured: false,
      mode: 'browser-dictation',
      unavailableReason: '',
    };
  }

  return {
    visible,
    canRecord: false,
    configured: false,
    mode: 'unavailable',
    unavailableReason: !recordingSupported
      ? '当前浏览器不支持录音，已切换文本输入'
      : '未配置语音服务，请在全局设置中配置后重试',
  };
}

/**
 * 判断上传提炼前是否需要前端轻量重采样为 16kHz 单声道 WAV（适配 OpenAI input_audio）。
 */
export function shouldTranscodeVoiceToWav(/** @type {any} */ {
  serverMode = 'local',
  voiceApiConfig = null,
  voiceSummarizeProtocol = null,
  baseMime = 'audio/webm',
} = {}) {
  if (baseMime !== 'audio/webm' && baseMime !== 'audio/mp4') return false;
  if (serverMode !== 'public-review' && voiceApiConfig?.apiBaseUrl) {
    return isOpenAiCompatibleVoiceUrl(voiceApiConfig.apiBaseUrl, voiceApiConfig.model);
  }
  return voiceSummarizeProtocol === 'openai';
}

/**
 * 全局设置「个人语音 API」折叠区的一行克制只读来源提示文案。
 */
export function describeVoiceRuntimeSource(/** @type {any} */ {
  voiceApiConfig = null,
  voiceSummarizeSource = 'none',
  voiceSttSource = 'none',
  browserDictationSupported = false,
  browserSttState = 'not_installed',
} = {}) {
  const sttPrefix = voiceSttSource === 'local-whisper'
    ? '本地离线转写'
    : (voiceSttSource === 'env-stt' || voiceSttSource === 'local-config-stt')
      ? 'Whisper 转写'
      : '';
  if (hasPersonalVoiceApiConfig(voiceApiConfig)) {
    return sttPrefix ? `当前使用：${sttPrefix} + 个人语音 API 提炼` : '当前使用：个人语音 API';
  }
  if (
    voiceSummarizeSource === 'env-voice'
    || voiceSummarizeSource === 'env-gemini'
    || voiceSummarizeSource === 'env-openai'
  ) {
    if (voiceSttSource === 'local-whisper') {
      return '当前使用：本地离线转写 + 本机通用 API 提炼';
    }
    if (sttPrefix) {
      return `当前使用：${sttPrefix} + 通用 API 提炼`;
    }
    return '当前使用：本机通用 API（已自动连接）';
  }
  if (voiceSummarizeSource === 'local-config') {
    return sttPrefix ? `当前使用：${sttPrefix} + 本机配置文件提炼` : '当前使用：本机配置文件语音服务';
  }
  if (browserSttState === 'ready') {
    return '当前使用：浏览器离线高清模型（本地免配置）';
  }
  if (browserDictationSupported) {
    return '当前使用：浏览器原生听写（仅转文字，配置 API 可开启 AI 提炼）';
  }
  return '未配置语音服务（填入下方 API 即可启用）';
}

/**
 * 组装 `/api/voice/summarize` 请求头：统一附带 X-Miyoo-Page-Token，仅本机模式透传个人 API 配置。
 */
export function buildVoiceSummarizeHeaders(/** @type {any} */ {
  serverMode = 'local',
  voiceApiConfig = null,
  audioMime = 'audio/webm',
  doc,
} = {}) {
  /** @type {Record<string, string>} */ const headers = withPageTokenHeaders({ 'Content-Type': audioMime }, doc);
  if (serverMode === 'public-review') return headers;
  const cfg = normalizeVoiceApiConfig(voiceApiConfig);
  if (cfg.apiBaseUrl) headers['X-Miyoo-Voice-Api-Base-Url'] = cfg.apiBaseUrl;
  if (cfg.apiKey) headers['X-Miyoo-Voice-Api-Key'] = cfg.apiKey;
  if (cfg.model) headers['X-Miyoo-Voice-Model'] = cfg.model;
  return headers;
}

/**
 * 判断是否应在画布顶角展示极克制迷你恢复入口（跨场景，或回复语音态但目标评论气泡已收起）。
 */
export function shouldShowVoiceBeacon(/** @type {any} */ state, /** @type {any} */ { currentSceneTabId = null, activeAnnotationId = null } = {}) {
  if (!state || state.phase === 'idle') return false;
  if (state.targetKind === 'prompt') return Boolean(state.sceneTabId && currentSceneTabId && state.sceneTabId !== currentSceneTabId);
  if (state.sceneTabId && currentSceneTabId && state.sceneTabId !== currentSceneTabId) return true;
  if (state.targetKind === 'reply' && state.replyNoteId && activeAnnotationId !== state.replyNoteId) return true;
  return false;
}

/**
 * 组装语音提炼完成后的原子 PATCH /api/annotations 请求体（不自动派发 Agent）。
 */
export function buildVoiceCommitPatch(/** @type {any} */ {
  snapshot,
  summary,
  transcript = '',
  attachment = null,
  author = '我',
  avatar = null,
  replyAvatar = null,
  replyId = null,
  createdAt = new Date().toISOString(),
}) {
  const ext = {
    ...(transcript ? { 'x-transcript': transcript } : {}),
    ...(attachment ? { 'x-attachments': [attachment] } : {}),
  };
  if (snapshot.targetKind === 'reply' && snapshot.replyNoteId) {
    return {
      op: 'reply',
      id: snapshot.replyNoteId,
      reply: { id: replyId, text: summary, author, 'x-author-avatar': replyAvatar, createdAt, ...ext },
    };
  }
  return {
    op: 'add',
    item: {
      id: snapshot.id,
      ...snapshot.anchor,
      text: summary,
      author,
      'x-author-avatar': avatar,
      createdAt,
      status: 'open',
      ...ext,
    },
  };
}

/**
 * 评论语音状态机纯 reducer：
 * - 全局互斥：非 idle 时忽略新 START，绝不覆盖进行中的录音或提炼；
 * - <1s 停录静默取消；<3s 取消直接作废；≥3s 取消给一次轻确认；
 * - 第 1 下 Esc 优先回缩为头像态不丢录音；
 * - 提炼与失败态仅存前端内存，绝不提前落盘。
 */
export function reduceVoiceComment(/** @type {any} */ state, /** @type {any} */ action) {
  switch (action.type) {
    case 'START': {
      if (state.phase !== 'idle') return state;
      return {
        ...INITIAL_VOICE_COMMENT_STATE,
        phase: 'recording',
        id: action.id,
        captureId: action.captureId ?? action.id ?? null,
        targetKind: action.targetKind === 'reply' ? 'reply' : (action.targetKind === 'prompt' ? 'prompt' : 'new'),
        replyNoteId: action.replyNoteId ?? null,
        sceneTabId: action.sceneTabId ?? null,
        anchor: action.anchor ?? null,
        draftText: typeof action.draftText === 'string' ? action.draftText : '',
        expanded: true,
        startedAt: action.startedAt ?? Date.now(),
        elapsedMs: 0,
        warned: false,
        confirmCancel: false,
      };
    }

    case 'UPDATE_ANCHOR': {
      if (state.phase === 'idle' || (state.id !== action.id && state.captureId !== action.id) || !state.anchor) return state;
      return {
        ...state,
        anchor: { ...state.anchor, ...action.patch },
      };
    }

    case 'TICK': {
      if (state.phase !== 'recording') return state;
      const elapsedMs = Math.max(0, action.elapsedMs ?? (Date.now() - state.startedAt));
      const warned = state.warned || elapsedMs >= VOICE_WARN_DURATION_MS;
      if (elapsedMs === state.elapsedMs && warned === state.warned) return state;
      return { ...state, elapsedMs, warned };
    }

    case 'COLLAPSE': {
      if (state.phase !== 'recording') return state;
      if (!state.expanded && !state.confirmCancel) return state;
      return { ...state, expanded: false, confirmCancel: false };
    }

    case 'EXPAND': {
      if (state.phase !== 'recording') return state;
      if (state.expanded) return state;
      return { ...state, expanded: true };
    }

    case 'ESCAPE': {
      if (state.phase === 'recording') {
        if (state.confirmCancel) return { ...state, confirmCancel: false };
        if (state.expanded) return { ...state, expanded: false };
        return state;
      }
      if (state.phase === 'error') {
        return { ...INITIAL_VOICE_COMMENT_STATE };
      }
      return state;
    }

    case 'REQUEST_CANCEL': {
      if (state.phase !== 'recording') return state;
      const elapsed = action.elapsedMs ?? state.elapsedMs;
      if (elapsed < VOICE_CONFIRM_CANCEL_MS) {
        return { ...INITIAL_VOICE_COMMENT_STATE };
      }
      return { ...state, confirmCancel: true };
    }

    case 'KEEP_RECORDING': {
      if (state.phase !== 'recording' || !state.confirmCancel) return state;
      return { ...state, confirmCancel: false };
    }

    case 'CONFIRM_CANCEL':
    case 'DISMISS':
    case 'COMMIT_SUCCESS':
    case 'SUMMARIZE_EMPTY': {
      if (state.phase === 'idle') return state;
      return { ...INITIAL_VOICE_COMMENT_STATE };
    }

    case 'STOP_CAPTURED': {
      if (state.phase !== 'recording') return state;
      const durationMs = Math.max(0, Math.round(action.durationMs ?? state.elapsedMs));
      const blob = action.blob ?? null;
      if (durationMs < VOICE_MIN_DURATION_MS || !blob || !blob.size) {
        return { ...INITIAL_VOICE_COMMENT_STATE };
      }
      return {
        ...state,
        phase: 'summarizing',
        expanded: true,
        confirmCancel: false,
        audioBlob: blob,
        audioMime: action.mime || 'audio/webm',
        companionTranscript: typeof action.companionTranscript === 'string' ? action.companionTranscript.trim() : '',
        durationMs,
        elapsedMs: durationMs,
        error: '',
        waitingForModel: false,
        createdAt: action.createdAt || new Date().toISOString(),
      };
    }

    case 'WAITING_FOR_MODEL': {
      if (state.phase !== 'summarizing') return state;
      return {
        ...state,
        phase: 'error',
        waitingForModel: true,
        error: action.message || VOICE_MODEL_DOWNLOADING_MESSAGE,
      };
    }

    case 'MODEL_WAIT_FAILED': {
      if (state.phase !== 'error' || !state.waitingForModel) return state;
      return {
        ...state,
        phase: 'error',
        waitingForModel: false,
        error: action.error || VOICE_MODEL_DOWNLOAD_FAILED_MESSAGE,
      };
    }

    case 'SUMMARIZE_ERROR': {
      if (state.phase !== 'summarizing') return state;
      return {
        ...state,
        phase: 'error',
        waitingForModel: false,
        error: action.error || '语音提炼失败，请重试',
      };
    }

    case 'RETRY_SUMMARIZE': {
      if (state.phase !== 'error' || !state.audioBlob) return state;
      return {
        ...state,
        phase: 'summarizing',
        waitingForModel: false,
        error: '',
      };
    }

    default:
      return state;
  }
}

/**
 * 根据离线语音模型状态变化，判断处于 waitingForModel 的语音评论应执行何种自动迁移：
 * - 'ready' → 'resume'（自动续跑提炼）
 * - 'error' / 'not_installed' → 'fail'（下载失败或被取消，回落常规 error 态）
 * - 其他（如 'downloading'）→ 'wait'
 */
export function resolveWaitingForModelTransition(/** @type {any} */ voiceState, /** @type {any} */ browserSttState) {
  if (!voiceState || !voiceState.waitingForModel || !voiceState.audioBlob) {
    return 'none';
  }
  if (browserSttState === 'ready') return 'resume';
  if (browserSttState === 'error' || browserSttState === 'not_installed') return 'fail';
  return 'wait';
}

const AUDIO_FALLBACK_ERROR_CODES = new Set([
  'VOICE_AUDIO_UNSUPPORTED',
  'VOICE_AUDIO_FORMAT_UNSUPPORTED',
  'VOICE_UNSUPPORTED_MEDIA_TYPE',
  'VOICE_UPSTREAM_FAILED',
]);

/**
 * 静默启动伴随听写：任何异常/不支持均吞错返回 null，绝不影响主 MediaRecorder 录音或弹提示。
 */
export function startCompanionDictationSafely(/** @type {any} */ { startDictation, enabled = false } = {}) {
  if (!enabled || typeof startDictation !== 'function') return null;
  try {
    return startDictation({
      onError: () => {},
      onEnd: () => {},
    });
  } catch {
    return null;
  }
}

/**
 * 幂等停止伴随听写并提取去空白逐字稿，任何异常均安全回退空串。
 */
export async function stopCompanionDictationSafely(/** @type {any} */ companion) {
  if (!companion || typeof companion.stop !== 'function') return '';
  try {
    const result = await companion.stop();
    return typeof result?.text === 'string' ? result.text.trim() : '';
  } catch {
    try { companion.cancel?.(); } catch { /* 清理忽略 */ }
    return '';
  }
}

async function parseErrorResponse(/** @type {any} */ response) {
  let code = '';
  let message = '语音提炼失败，请重试';
  try {
    const errJson = await response.json();
    if (typeof errJson?.code === 'string') code = errJson.code;
    if (typeof errJson?.message === 'string' && errJson.message.trim()) message = errJson.message.trim();
  } catch {
    // 非 JSON 错误体保留默认轻文案
  }
  return { code, message };
}

/**
 * 执行音频提炼主链路 + 纯文本大模型网关自动兜底：
 * 1) 优先发原始音频流（按需 WAV 重采样）；
 * 2) 若网关静默丢弃音频（audioUnsupported）或返回音频不支持错误、或返回 empty 但存在伴随听写文本，
 *    自动二次请求 JSON 文本提炼模式；
 * 3) 若确认网关不支持音频且无伴随听写文本，返回明确错误提示，绝不误报「未检测到有效修改意见」。
 */
export async function executeVoiceSummarizeFlow(/** @type {any} */ {
  snapshot,
  baseMime = 'audio/webm',
  serverMode = 'local',
  voiceApiConfig = null,
  voiceSummarizeProtocol = null,
  url = VOICE_API.summarize,
  fetchImpl = fetch,
  transcodeToWav = null,
  browserSttState = 'not_installed',
  preferBrowserStt = false,
  transcribeInBrowser = null,
  onTriggerBrowserSttDownload = null,
  onAudioUnsupportedDetected = null,
  onStatus = null,
  doc,
  signal,
}) {
  const companionTranscript = typeof snapshot?.companionTranscript === 'string'
    ? snapshot.companionTranscript.trim()
    : '';
  const isLocal = serverMode !== 'public-review';
  const canUseBrowserStt = isLocal && browserSttState === 'ready' && typeof transcribeInBrowser === 'function';
  const useOpenAiTranscode = shouldTranscodeVoiceToWav({
    serverMode,
    voiceApiConfig,
    voiceSummarizeProtocol,
    baseMime,
  });

  const runTextSummarize = async (/** @type {any} */ transcriptText) => {
    const cleaned = String(transcriptText || '').trim();
    if (!cleaned) return { kind: 'empty' };
    const textHeaders = buildVoiceSummarizeHeaders({
      serverMode,
      voiceApiConfig,
      audioMime: 'application/json',
      doc,
    });
    const textResponse = await fetchImpl(url, {
      method: 'POST',
      headers: textHeaders,
      body: JSON.stringify({ transcript: cleaned }),
      signal,
    });
    if (!textResponse.ok) {
      const err = await parseErrorResponse(textResponse);
      throw new Error(err.message);
    }
    const textResult = await textResponse.json();
    if (textResult?.status === 'empty' || !String(textResult?.summary || '').trim()) {
      return { kind: 'empty' };
    }
    return {
      kind: 'ok',
      summary: String(textResult.summary).trim(),
      transcript: (typeof textResult.transcript === 'string' && textResult.transcript.trim())
        ? textResult.transcript.trim()
        : cleaned,
    };
  };

  const runBrowserSttThenSummarize = async () => {
    const offlineText = String(await transcribeInBrowser(snapshot.audioBlob, { signal }) || '').trim();
    if (offlineText) {
      return await runTextSummarize(offlineText);
    }
    if (companionTranscript) {
      return await runTextSummarize(companionTranscript);
    }
    return { kind: 'empty' };
  };

  const handleAudioUnsupported = async () => {
    onAudioUnsupportedDetected?.();
    if (canUseBrowserStt) {
      try {
        return await runBrowserSttThenSummarize();
      } catch (err) {
        if (signal?.aborted || /** @type {any} */ (err)?.name === 'AbortError') throw err;
        if (companionTranscript) {
          return await runTextSummarize(companionTranscript);
        }
        throw err;
      }
    }
    if (isLocal && browserSttState === 'not_installed' && typeof onTriggerBrowserSttDownload === 'function') {
      let triggered = false;
      try {
        triggered = (await onTriggerBrowserSttDownload()) !== false;
      } catch {
        triggered = false;
      }
      if (triggered) {
        onStatus?.('当前接口不支持音频，已在后台准备离线高清模型（仅首次）');
      }
      if (companionTranscript) {
        return await runTextSummarize(companionTranscript);
      }
      if (triggered) {
        return {
          kind: 'waiting_model',
          message: VOICE_MODEL_DOWNLOADING_MESSAGE,
        };
      }
      return {
        kind: 'error',
        message: '离线高清模型下载启动失败，请在全局设置中重试下载',
      };
    }
    if (isLocal && browserSttState === 'downloading') {
      if (companionTranscript) {
        return await runTextSummarize(companionTranscript);
      }
      return { kind: 'waiting_model', message: VOICE_MODEL_DOWNLOADING_MESSAGE };
    }
    if (isLocal && browserSttState === 'error') {
      if (companionTranscript) {
        return await runTextSummarize(companionTranscript);
      }
      return { kind: 'error', message: '离线高清模型下载失败，请在全局设置中重试下载' };
    }
    if (companionTranscript) {
      return await runTextSummarize(companionTranscript);
    }
    return { kind: 'error', message: VOICE_AUDIO_UNSUPPORTED_MESSAGE };
  };

  // 已知当前纯文本通道不支持音频且本机离线高清模型已就绪时，直接离线转写 + JSON 提炼
  if (preferBrowserStt && canUseBrowserStt) {
    return await runBrowserSttThenSummarize();
  }

  let summarizeBlob = snapshot.audioBlob;
  let summarizeMime = baseMime;
  if (useOpenAiTranscode && typeof transcodeToWav === 'function') {
    try {
      summarizeBlob = await transcodeToWav(snapshot.audioBlob);
      summarizeMime = 'audio/wav';
    } catch (transcodeErr) {
      if (companionTranscript) {
        return await runTextSummarize(companionTranscript);
      }
      throw transcodeErr;
    }
  }

  const sendAudioRequest = (/** @type {any} */ blob, /** @type {any} */ mime) => {
    const audioHeaders = buildVoiceSummarizeHeaders({
      serverMode,
      voiceApiConfig,
      audioMime: mime,
      doc,
    });
    return fetchImpl(url, {
      method: 'POST',
      headers: audioHeaders,
      body: blob,
      signal,
    });
  };

  let audioResponse = await sendAudioRequest(summarizeBlob, summarizeMime);
  let wavRetried = false;

  if (!audioResponse.ok) {
    let err = await parseErrorResponse(audioResponse);
    // 服务端本地 Whisper CLI 需要 WAV 时，自动转 16kHz 单声道 WAV 重试一次（最多 1 次防死循环）
    if (
      audioResponse.status === 422
      && err.code === 'VOICE_AUDIO_NEEDS_WAV'
      && !wavRetried
      && summarizeMime !== 'audio/wav'
      && typeof transcodeToWav === 'function'
    ) {
      wavRetried = true;
      try {
        summarizeBlob = await transcodeToWav(snapshot.audioBlob);
        summarizeMime = 'audio/wav';
      } catch (transcodeErr) {
        if (companionTranscript) {
          return await runTextSummarize(companionTranscript);
        }
        throw transcodeErr;
      }
      audioResponse = await sendAudioRequest(summarizeBlob, summarizeMime);
      if (!audioResponse.ok) {
        err = await parseErrorResponse(audioResponse);
      }
    }

    if (!audioResponse.ok) {
      if (err.code === 'VOICE_AUDIO_UNSUPPORTED' || err.code === 'VOICE_AUDIO_FORMAT_UNSUPPORTED') {
        return await handleAudioUnsupported();
      }
      const canFallback = companionTranscript && (
        AUDIO_FALLBACK_ERROR_CODES.has(err.code)
        || audioResponse.status === 400
        || audioResponse.status === 415
        || audioResponse.status === 422
        || audioResponse.status === 502
      );
      if (canFallback) {
        return await runTextSummarize(companionTranscript);
      }
      throw new Error(err.message);
    }
  }

  const audioResult = await audioResponse.json();
  if (audioResult?.status === 'ok' && String(audioResult?.summary || '').trim()) {
    return {
      kind: 'ok',
      summary: String(audioResult.summary).trim(),
      transcript: typeof audioResult.transcript === 'string' ? audioResult.transcript.trim() : '',
    };
  }

  const audioUnsupported = Boolean(audioResult?.audioUnsupported);
  if (audioUnsupported) {
    return await handleAudioUnsupported();
  }
  if (companionTranscript) {
    return await runTextSummarize(companionTranscript);
  }
  return { kind: 'empty' };
}
