// @ts-check
import { requestJson } from '../lib/request-json.mjs';

/**
 * @typedef {import('../lib/request-json.mjs').RequestJsonOptions} RequestJsonOptions
 */

/**
 * 新建空白 HTML Frame（POST /api/frames）
 * @param {Record<string, unknown>} payload
 * @param {RequestJsonOptions} [options]
 */
export function createBlankFrame(payload, options = {}) {
  return requestJson('/api/frames', {
    ...options,
    method: 'POST',
    body: payload,
    withPageToken: true,
    fallbackMessage: '创建空白 Frame 失败',
  });
}

/**
 * 更新本地 HTML Frame 样式/文案覆写（PATCH /api/frames/:frameId）
 * @param {string} frameId
 * @param {Array<Record<string, unknown>> | Record<string, unknown>} ops
 * @param {RequestJsonOptions} [options]
 */
export function patchFrameHtml(frameId, ops, options = {}) {
  const id = encodeURIComponent(String(frameId));
  const body = Array.isArray(ops) ? { ops } : ops;
  return requestJson(`/api/frames/${id}`, {
    ...options,
    method: 'PATCH',
    body,
    withPageToken: true,
    fallbackMessage: '保存 Frame 修改失败',
  });
}

/**
 * 删除本地 HTML Frame（DELETE /api/frames/:frameId）
 * @public
 * @param {string} frameId
 * @param {RequestJsonOptions} [options]
 */
export function deleteFrameHtml(frameId, options = {}) {
  const id = encodeURIComponent(String(frameId));
  return requestJson(`/api/frames/${id}`, {
    ...options,
    method: 'DELETE',
    withPageToken: true,
    fallbackMessage: '删除 Frame 失败',
  });
}
