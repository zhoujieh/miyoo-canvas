// @ts-check
import { requestJson } from '../lib/request-json.mjs';

/**
 * @typedef {import('../lib/request-json.mjs').RequestJsonOptions} RequestJsonOptions
 */

/**
 * 新建空白 HTML Frame（POST /api/frames）
 * @param {Record<string, any>} payload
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
 * @param {Array<Record<string, any>> | Record<string, any>} ops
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

/**
 * 查询 Figma Token 配置状态（GET /api/figma/token）
 * @param {RequestJsonOptions} [options]
 */
export function getFigmaTokenStatus(options = {}) {
  return requestJson('/api/figma/token', {
    ...options,
    method: 'GET',
    withPageToken: true,
    fallbackMessage: '获取 Figma 连接状态失败',
  });
}

/**
 * 验证并保存 Figma Personal Access Token（PUT /api/figma/token）
 * @param {string} token
 * @param {RequestJsonOptions} [options]
 */
export function saveFigmaToken(token, options = {}) {
  return requestJson('/api/figma/token', {
    ...options,
    method: 'PUT',
    body: { token },
    withPageToken: true,
    fallbackMessage: '验证并保存 Figma Token 失败',
  });
}

/**
 * 清除本地保存的 Figma Token（DELETE /api/figma/token）
 * @param {RequestJsonOptions} [options]
 */
export function clearFigmaToken(options = {}) {
  return requestJson('/api/figma/token', {
    ...options,
    method: 'DELETE',
    withPageToken: true,
    fallbackMessage: '清除 Figma Token 失败',
  });
}

/**
 * 预检 Figma 链接或剪贴板信封，返回文件标题与 Pages 列表（POST /api/figma/inspect）
 * @param {{ url?: string, clipboardHtml?: string }} source
 * @param {RequestJsonOptions} [options]
 */
export function inspectFigmaSource({ url, clipboardHtml } = {}, options = {}) {
  /** @type {Record<string, any>} */
  const body = {};
  if (url) body.url = url;
  if (clipboardHtml) body.clipboardHtml = clipboardHtml;
  return requestJson('/api/figma/inspect', {
    ...options,
    method: 'POST',
    body,
    withPageToken: true,
    fallbackMessage: '读取 Figma 设计稿信息失败',
  });
}

/**
 * 启动 Figma 导入后台任务（POST /api/figma/import）
 * @param {{
 *   fileKey: string,
 *   scope: 'pages' | 'nodes',
 *   pageIds?: string[],
 *   nodeIds?: string[],
 *   targetSceneId?: string | null,
 *   importPrototypeLinks?: boolean,
 *   pastePoint?: { x: number, y: number } | null,
 * }} payload
 * @param {RequestJsonOptions} [options]
 */
export function startFigmaImport(payload, options = {}) {
  return requestJson('/api/figma/import', {
    ...options,
    method: 'POST',
    body: payload,
    withPageToken: true,
    fallbackMessage: '启动 Figma 导入任务失败',
  });
}

/**
 * 查询 Figma 导入后台任务进度（GET /api/figma/import/:jobId）
 * @param {string} jobId
 * @param {RequestJsonOptions} [options]
 */
export function getFigmaImportJob(jobId, options = {}) {
  const id = encodeURIComponent(String(jobId));
  return requestJson(`/api/figma/import/${id}`, {
    ...options,
    method: 'GET',
    withPageToken: true,
    fallbackMessage: '查询 Figma 导入进度失败',
  });
}
