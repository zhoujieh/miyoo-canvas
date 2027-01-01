// @ts-check
import { requestJson } from '../lib/request-json.mjs';

/**
 * @typedef {import('../lib/request-json.mjs').RequestJsonOptions} RequestJsonOptions
 */

/** @type {Map<string, string>} */
const frameEtagCache = new Map();
/** @type {Map<string, string>} */
const localPatchedEtags = new Map();

/**
 * 读取前端缓存的指定 Frame 最新 ETag。
 * @param {string} frameId
 * @returns {string | null}
 */
export function getFrameEtag(frameId) {
  if (typeof frameId !== 'string' || !frameId) return null;
  return frameEtagCache.get(frameId) ?? null;
}

/**
 * 更新前端缓存的 Frame ETag（`etag` 为空时清除条目）。
 * @param {string} frameId
 * @param {string | null | undefined} etag
 * @param {{ localPatch?: boolean }} [options]
 */
export function setFrameEtag(frameId, etag, { localPatch = false } = {}) {
  if (typeof frameId !== 'string' || !frameId) return;
  if (typeof etag === 'string' && etag.trim()) {
    const clean = etag.trim();
    frameEtagCache.set(frameId, clean);
    if (localPatch) localPatchedEtags.set(frameId, clean);
    else if (localPatchedEtags.get(frameId) !== clean) localPatchedEtags.delete(frameId);
  } else {
    frameEtagCache.delete(frameId);
    localPatchedEtags.delete(frameId);
  }
}

/**
 * 从 `/api/canvas` 响应批量同步初始 Frame ETag 映射。
 * @param {Record<string, unknown> | null | undefined} map
 */
export function syncFrameEtags(map) {
  if (!map || typeof map !== 'object') return;
  for (const [frameId, etag] of Object.entries(map)) {
    if (typeof frameId === 'string' && frameId && typeof etag === 'string' && etag.trim()) {
      frameEtagCache.set(frameId, etag.trim());
    }
  }
}

/** 清空当前项目的 Frame ETag 缓存（项目切换或单测隔离用）。 */
export function clearFrameEtags() {
  frameEtagCache.clear();
  localPatchedEtags.clear();
}

/**
 * 判断该 `frame` SSE 事件是否需要触发 iframe 重新加载（本端刚落盘的 `frame_patch` 回声免重复重载）。
 * @param {{ frameId?: unknown, etag?: unknown, op?: unknown, action?: unknown, deleted?: unknown } | null | undefined} payload
 * @returns {boolean}
 */
export function shouldReloadForFrameSse(payload) {
  if (!payload || typeof payload !== 'object') return false;
  const frameId = typeof payload.frameId === 'string' ? payload.frameId.trim() : '';
  if (!frameId) return false;
  const deleted = payload.deleted === true || payload.action === 'deleted' || payload.op === 'frame_delete';
  if (deleted) return true;
  const etag = typeof payload.etag === 'string' && payload.etag.trim() ? payload.etag.trim() : null;
  if (payload.op === 'frame_patch' && etag !== null && localPatchedEtags.get(frameId) === etag) {
    return false;
  }
  return true;
}

/**
 * 应用来自 SSE `frame` 通道的变更事件：更新本地 ETag 缓存并判断是否需要刷新 iframe 视图。
 * @param {{ frameId?: unknown, etag?: unknown, op?: unknown, action?: unknown, deleted?: unknown } | null | undefined} payload
 * @returns {{ frameId: string, etag: string | null, shouldReload: boolean } | null}
 */
export function applyFrameSseEvent(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const frameId = typeof payload.frameId === 'string' ? payload.frameId.trim() : '';
  if (!frameId) return null;
  const deleted = payload.deleted === true || payload.action === 'deleted' || payload.op === 'frame_delete';
  const etag = typeof payload.etag === 'string' && payload.etag.trim() ? payload.etag.trim() : null;
  const shouldReload = shouldReloadForFrameSse(payload);
  if (deleted) {
    setFrameEtag(frameId, null);
  } else if (etag) {
    frameEtagCache.set(frameId, etag);
    if (shouldReload) localPatchedEtags.delete(frameId);
  }
  return { frameId, etag: deleted ? null : etag, shouldReload };
}

/**
 * 新建空白 HTML Frame（POST /api/frames）
 * @param {Record<string, unknown>} payload
 * @param {RequestJsonOptions} [options]
 */
export async function createBlankFrame(payload, options = {}) {
  const result = await requestJson('/api/frames', {
    ...options,
    method: 'POST',
    body: payload,
    withPageToken: true,
    fallbackMessage: '创建空白 Frame 失败',
  });
  if (typeof result?.frameId === 'string' && typeof result?.etag === 'string' && result.etag) {
    setFrameEtag(result.frameId, result.etag);
  }
  return result;
}

/**
 * 更新本地 HTML Frame 样式/文案覆写（PATCH /api/frames/:frameId），自动携带 `If-Match` 并发保护头
 * @param {string} frameId
 * @param {Array<Record<string, unknown>> | Record<string, unknown>} ops
 * @param {RequestJsonOptions & { expectedEtag?: string | null, ifMatch?: string | null }} [options]
 */
export async function patchFrameHtml(frameId, ops, options = {}) {
  const id = encodeURIComponent(String(frameId));
  const body = Array.isArray(ops) ? { ops } : ops;
  const { expectedEtag: optExpectedEtag, ifMatch, headers: rawHeaders, ...restOptions } = options;
  const expectedEtag = optExpectedEtag ?? ifMatch ?? getFrameEtag(frameId);
  const headers = {
    ...(rawHeaders ?? {}),
    ...(typeof expectedEtag === 'string' && expectedEtag.trim() ? { 'If-Match': expectedEtag.trim() } : {}),
  };
  try {
    const result = await requestJson(`/api/frames/${id}`, {
      ...restOptions,
      method: 'PATCH',
      headers,
      body,
      withPageToken: true,
      fallbackMessage: '保存 Frame 修改失败',
    });
    if (typeof result?.etag === 'string' && result.etag) {
      setFrameEtag(frameId, result.etag, { localPatch: true });
    }
    return result;
  } catch (error) {
    const err = /** @type {{ status?: number, payload?: { etag?: unknown } }} */ (error);
    if ((err?.status === 409 || err?.status === 412) && typeof err?.payload?.etag === 'string' && err.payload.etag) {
      setFrameEtag(frameId, err.payload.etag);
    }
    throw error;
  }
}

/**
 * 全量恢复或清理本地 HTML Frame 原文（用于 Agent 历史撤销/重做，走统一写盘锁与 `frame` SSE 广播）
 * @param {string} frameId
 * @param {string | null} html
 * @param {RequestJsonOptions & { expectedEtag?: string | null }} [options]
 */
export async function restoreFrameHtml(frameId, html, options = {}) {
  const id = encodeURIComponent(String(frameId));
  const { expectedEtag, headers: rawHeaders, ...restOptions } = options;
  const headers = {
    ...(rawHeaders ?? {}),
    ...(typeof expectedEtag === 'string' && expectedEtag.trim() ? { 'If-Match': expectedEtag.trim() } : {}),
  };
  const result = await requestJson(`/api/frames/${id}`, {
    ...restOptions,
    method: 'PATCH',
    headers,
    body: { op: 'restore_html', html },
    withPageToken: true,
    fallbackMessage: '恢复 Frame 内容失败',
  });
  setFrameEtag(frameId, html === null ? null : (typeof result?.etag === 'string' ? result.etag : null));
  return result;
}

/**
 * 删除本地 HTML Frame（DELETE /api/frames/:frameId）
 * @public
 * @param {string} frameId
 * @param {RequestJsonOptions} [options]
 */
export async function deleteFrameHtml(frameId, options = {}) {
  const id = encodeURIComponent(String(frameId));
  const result = await requestJson(`/api/frames/${id}`, {
    ...options,
    method: 'DELETE',
    withPageToken: true,
    fallbackMessage: '删除 Frame 失败',
  });
  setFrameEtag(frameId, null);
  return result;
}
