import { withPageTokenHeaders } from '../canvas/project-path.mjs';
import { hasPersonalVoiceApiConfig, normalizeVoiceApiConfig } from '../workspace/preferences.mjs';
import {
  VOICE_CONFIRM_CANCEL_MS,
  VOICE_MIN_DURATION_MS,
  VOICE_WARN_DURATION_MS,
} from './voice-audio.mjs';

export const INITIAL_VOICE_COMMENT_STATE = Object.freeze({
  phase: 'idle', // 'idle' | 'recording' | 'summarizing' | 'error'
  id: null,
  targetKind: 'new', // 'new' | 'reply'
  replyNoteId: null,
  sceneTabId: null,
  anchor: null,
  expanded: true,
  startedAt: 0,
  elapsedMs: 0,
  warned: false,
  confirmCancel: false,
  audioBlob: null,
  audioMime: '',
  durationMs: 0,
  error: '',
  createdAt: '',
});

/**
 * 判断当前会话是否具备发起语音评论的条件（支持录音 + 服务端或本机个人 API 已配置）。
 */
export function resolveVoiceAvailability({
  serverMode = 'local',
  voiceSummarizeEnabled = false,
  voiceApiConfig = null,
  recordingSupported = true,
} = {}) {
  const isPublicReview = serverMode === 'public-review';
  const hasServer = Boolean(voiceSummarizeEnabled);
  const hasPersonal = !isPublicReview && hasPersonalVoiceApiConfig(voiceApiConfig);
  const configured = hasServer || hasPersonal;
  // 公网评审台下服务端未配语音时直接隐藏语音入口；本机模式下始终保留入口并在点击时友好降级提示
  const visible = isPublicReview ? hasServer : true;
  let unavailableReason = '';
  if (!recordingSupported) unavailableReason = '当前浏览器不支持录音，已切换文本输入';
  else if (!configured) unavailableReason = '未配置语音服务，请在全局设置中配置后重试';
  return {
    visible,
    canRecord: Boolean(recordingSupported && configured),
    configured,
    unavailableReason,
  };
}

/**
 * 组装 `/api/voice/summarize` 请求头：统一附带 X-Miyoo-Page-Token，仅本机模式透传个人 API 配置。
 */
export function buildVoiceSummarizeHeaders({
  serverMode = 'local',
  voiceApiConfig = null,
  audioMime = 'audio/webm',
  doc,
} = {}) {
  const headers = withPageTokenHeaders({ 'Content-Type': audioMime }, doc);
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
export function shouldShowVoiceBeacon(state, { currentSceneTabId = null, activeAnnotationId = null } = {}) {
  if (!state || state.phase === 'idle') return false;
  if (state.sceneTabId && currentSceneTabId && state.sceneTabId !== currentSceneTabId) return true;
  if (state.targetKind === 'reply' && state.replyNoteId && activeAnnotationId !== state.replyNoteId) return true;
  return false;
}

/**
 * 组装语音提炼完成后的原子 PATCH /api/annotations 请求体（不自动派发 Agent）。
 */
export function buildVoiceCommitPatch({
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
export function reduceVoiceComment(state, action) {
  switch (action.type) {
    case 'START': {
      if (state.phase !== 'idle') return state;
      return {
        ...INITIAL_VOICE_COMMENT_STATE,
        phase: 'recording',
        id: action.id,
        targetKind: action.targetKind === 'reply' ? 'reply' : 'new',
        replyNoteId: action.replyNoteId ?? null,
        sceneTabId: action.sceneTabId ?? null,
        anchor: action.anchor ?? null,
        expanded: true,
        startedAt: action.startedAt ?? Date.now(),
        elapsedMs: 0,
        warned: false,
        confirmCancel: false,
      };
    }

    case 'UPDATE_ANCHOR': {
      if (state.phase === 'idle' || state.id !== action.id || !state.anchor) return state;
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
        durationMs,
        elapsedMs: durationMs,
        error: '',
        createdAt: action.createdAt || new Date().toISOString(),
      };
    }

    case 'SUMMARIZE_ERROR': {
      if (state.phase !== 'summarizing') return state;
      return {
        ...state,
        phase: 'error',
        error: action.error || '语音提炼失败，请重试',
      };
    }

    case 'RETRY_SUMMARIZE': {
      if (state.phase !== 'error' || !state.audioBlob) return state;
      return {
        ...state,
        phase: 'summarizing',
        error: '',
      };
    }

    default:
      return state;
  }
}
