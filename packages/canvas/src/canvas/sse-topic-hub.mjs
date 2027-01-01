// @ts-check
import { REALTIME_SSE_EVENTS } from '@miyoo/schema/realtime-events';
import { applyFrameSseEvent } from '../frame/frame-api-client.mjs';
import { refreshPageToken } from '../lib/project-path.mjs';

/**
 * 轻量 SSE 主题分发器（subscribe / emit），让扩展模块按需直连订阅事件，避免触发顶层 useCanvasData 重渲染
 */
export function createSseTopicHub() {
  /** @type {Map<string, Set<(payload: any) => void>>} */
  const topics = new Map();
  return Object.freeze({
    /**
     * @param {string} topic
     * @param {(payload: any) => void} handler
     * @returns {() => void}
     */
    subscribe(topic, handler) {
      if (!topic || typeof handler !== 'function') return () => {};
      let bucket = topics.get(topic);
      if (!bucket) {
        bucket = new Set();
        topics.set(topic, bucket);
      }
      bucket.add(handler);
      return () => {
        const cur = topics.get(topic);
        if (!cur) return;
        cur.delete(handler);
        if (cur.size === 0) topics.delete(topic);
      };
    },
    /**
     * @param {string} topic
     * @param {any} [payload]
     */
    emit(topic, payload = undefined) {
      const bucket = topic ? topics.get(topic) : null;
      if (!bucket || bucket.size === 0) return;
      for (const listener of [...bucket]) {
        try { listener(payload); } catch { /* 忽略单个订阅回调异常 */ }
      }
    },
  });
}

export const sseTopicHub = createSseTopicHub();

/**
 * 转发具名 `figma-import-progress` SSE 事件到主题总线
 * @param {any} event
 */
export function forwardFigmaImportSseEvent(event) {
  try {
    const payload = event?.data ? JSON.parse(event.data) : null;
    if (payload) sseTopicHub.emit(REALTIME_SSE_EVENTS.FIGMA_IMPORT_PROGRESS, payload);
  } catch { /* 忽略格式异常的导入进度事件 */ }
}

/**
 * 转发具名 `op-log` SSE 事件到主题总线
 * @param {{ data?: string }} event
 */
export function forwardOpLogSseEvent(event) {
  try {
    const payload = event?.data ? JSON.parse(event.data) : null;
    if (payload) sseTopicHub.emit(REALTIME_SSE_EVENTS.OP_LOG, payload);
  } catch { /* 忽略格式异常的操作日志事件 */ }
}

/**
 * 转发具名 `frame` SSE 事件到主题总线，并同步刷新前端 Frame ETag 缓存
 * @param {{ data?: string }} event
 */
export function forwardFrameSseEvent(event) {
  try {
    const payload = event?.data ? JSON.parse(event.data) : null;
    if (payload) {
      applyFrameSseEvent(payload);
      sseTopicHub.emit(REALTIME_SSE_EVENTS.FRAME, payload);
    }
  } catch { /* 忽略格式异常的 Frame 变更事件 */ }
}

/** @param {EventSource} events */
export function bindTopicSseEvents(events) {
  events.addEventListener(REALTIME_SSE_EVENTS.FIGMA_IMPORT_PROGRESS, forwardFigmaImportSseEvent);
  events.addEventListener(REALTIME_SSE_EVENTS.OP_LOG, forwardOpLogSseEvent);
  events.addEventListener(REALTIME_SSE_EVENTS.FRAME, forwardFrameSseEvent);
}

/** @param {{ rev?: number | null, delta?: unknown } | null} payload */
export function emitSseStateRev(payload) {
  if (payload && payload.rev !== null && Number.isFinite(payload.rev)) {
    sseTopicHub.emit(REALTIME_SSE_EVENTS.STATE_REV, { rev: payload.rev, hasDelta: Boolean(payload.delta) });
  }
}

/**
 * 处理 SSE 连接打开事件：断线重连（含服务平滑重启）时主动刷新 PageToken，避免旧 token 导致原生 fetch 报 403。
 * @param {{
 *   isReconnect: boolean,
 *   setConnected?: (value: boolean) => void,
 *   emitSseOpen?: (payload: { reconnect: boolean }) => void,
 *   refreshToken?: () => unknown,
 *   isDeferred?: () => boolean,
 *   markDirty?: () => void,
 *   refreshCanvas?: () => unknown,
 * }} params
 */
export function handleCanvasSseOpen({
  isReconnect,
  setConnected,
  emitSseOpen = payload => sseTopicHub.emit('sse-open', payload),
  refreshToken = refreshPageToken,
  isDeferred,
  markDirty,
  refreshCanvas,
}) {
  setConnected?.(true);
  if (isReconnect) {
    void refreshToken?.();
  }
  emitSseOpen?.({ reconnect: isReconnect });
  if (isDeferred?.()) {
    markDirty?.();
    return;
  }
  void refreshCanvas?.();
}

/**
 * 若默认 `message` SSE 载荷为 `figma-import-progress`，转发并返回 `true`
 * @param {unknown} rawData
 * @returns {boolean}
 */
export function tryForwardFigmaProgressMessage(rawData) {
  try {
    const raw = typeof rawData === 'string' ? JSON.parse(rawData) : null;
    if (raw?.type === REALTIME_SSE_EVENTS.FIGMA_IMPORT_PROGRESS) {
      sseTopicHub.emit(REALTIME_SSE_EVENTS.FIGMA_IMPORT_PROGRESS, raw);
      return true;
    }
  } catch { /* 按常规状态事件处理 */ }
  return false;
}
