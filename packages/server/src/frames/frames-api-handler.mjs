// @ts-check
/**
 * 本地 Frame 管理 HTTP API 处理器：
 * - `POST /api/frames`：创建空白 HTML Frame
 * - `PATCH /api/frames/:frameId`：原子覆写样式与叶子文本
 * - `DELETE /api/frames/:frameId`：安全删除 Frame HTML
 * 强制校验同源与 PageToken（复用 `verifySameOriginAndPageToken`）。
 */

import { authorizeLocalProtectedRequest } from '../domains/security-public/local-trust-auth.mjs';
import { readJsonBodyLimited } from '../v14-routes.mjs';
import {
  createBlankFrameHtml,
  deleteFrameHtml,
  isValidFrameId,
} from './frame-html-store.mjs';
import { patchFrameHtml } from './frame-override-patcher.mjs';

const FRAME_ITEM_PATH_RE = /^\/api\/frames\/([^/]+)$/;
const MAX_CREATE_BODY_BYTES = 16 * 1024;
const MAX_PATCH_BODY_BYTES = 512 * 1024;

/**
 * 统一 JSON 响应发送器（兼容 `ctx.deps.http.json` 与原生 `ServerResponse`）。
 * @param {any} ctx
 * @param {number} status
 * @param {Record<string, any>} body
 * @param {Record<string, string>} [headers]
 */
function sendJson(ctx, status, body, headers) {
  if (typeof ctx?.deps?.http?.json === 'function') {
    return ctx.deps.http.json(ctx.response, status, body, headers);
  }
  const payload = JSON.stringify(body);
  ctx.response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...(headers ?? {}),
  });
  ctx.response.end(payload);
}

/**
 * 安全解析请求体 JSON；空体在允许时返回 `{}`。
 * @param {any} request
 * @param {number} maxBytes
 * @param {boolean} allowEmpty
 */
async function readJsonOrDefault(request, maxBytes, allowEmpty) {
  if (request && typeof request.body === 'object' && request.body !== null) {
    return request.body;
  }
  try {
    return await readJsonBodyLimited(request, maxBytes);
  } catch (error) {
    if (error instanceof SyntaxError) {
      if (allowEmpty && /Unexpected end of JSON input/i.test(error.message)) {
        return {};
      }
      throw Object.assign(new Error('请求体不是合法 JSON'), { status: 400, code: 'JSON_INVALID' });
    }
    throw error;
  }
}

/**
 * 从 `/api/frames/:frameId` 中解码并强校验 `frameId`。
 * @param {string} rawSegment
 */
function decodeFrameIdSegment(rawSegment) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    return null;
  }
  return isValidFrameId(decoded) ? decoded : null;
}

/**
 * 处理 `/api/frames` 与 `/api/frames/:frameId` 请求。
 * @param {any} ctx
 * @returns {Promise<void>}
 */
export async function handleFramesApiRequest(ctx) {
  const { request, rt, subpath, origin } = ctx;
  const method = String(request?.method ?? 'GET').toUpperCase();
  const normalizedPath = typeof subpath === 'string'
    ? subpath
    : String(request?.url ?? '').split('?')[0];

  const auth = authorizeLocalProtectedRequest(request, origin, {
    verifyControlToken: ctx.verifyControlToken ?? null,
    verifyAgentToken: ctx.verifyAgentToken ?? null,
    verifyPageToken: rt?.verifyPageToken ?? null,
    requirePageToken: true,
    allowFetchSiteNone: true,
    crossSiteMessage: '禁止跨站修改本地 Frame',
  });
  if (!auth.ok) {
    sendJson(ctx, auth.status, { ok: false, ...auth.body });
    return;
  }

  const descDir = rt?.descDir;
  if (typeof descDir !== 'string' || !descDir) {
    sendJson(ctx, 500, { ok: false, code: 'DESC_DIR_MISSING', message: '项目描述目录未就绪' });
    return;
  }

  try {
    if (normalizedPath === '/api/frames') {
      if (method !== 'POST') {
        sendJson(ctx, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', message: '仅支持 POST /api/frames' }, { Allow: 'POST' });
        return;
      }
      const body = await readJsonOrDefault(request, MAX_CREATE_BODY_BYTES, true);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson(ctx, 400, { ok: false, code: 'BODY_INVALID', message: '请求体必须是 JSON 对象' });
        return;
      }
      const created = await createBlankFrameHtml(descDir, {
        ...(body.frameId !== undefined ? { frameId: body.frameId } : {}),
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.width !== undefined ? { width: body.width } : {}),
        ...(body.height !== undefined ? { height: body.height } : {}),
        ...(body.background !== undefined ? { background: body.background } : {}),
      });
      sendJson(ctx, 201, { ok: true, frameId: created.frameId, path: created.path });
      return;
    }

    const match = FRAME_ITEM_PATH_RE.exec(normalizedPath);
    if (!match) {
      sendJson(ctx, 404, { ok: false, code: 'NOT_FOUND', message: '未匹配 Frame API 路由' });
      return;
    }

    const frameId = decodeFrameIdSegment(match[1]);
    if (!frameId) {
      sendJson(ctx, 400, { ok: false, code: 'FRAME_ID_INVALID', message: 'frameId 格式无效' });
      return;
    }

    if (method === 'PATCH') {
      const body = await readJsonOrDefault(request, MAX_PATCH_BODY_BYTES, false);
      const patched = await patchFrameHtml(descDir, frameId, body);
      sendJson(ctx, 200, patched);
      return;
    }

    if (method === 'DELETE') {
      const deleted = await deleteFrameHtml(descDir, frameId);
      sendJson(ctx, 200, { ok: true, frameId: deleted.frameId, deleted: deleted.deleted });
      return;
    }

    sendJson(
      ctx,
      405,
      { ok: false, code: 'METHOD_NOT_ALLOWED', message: '仅支持 PATCH 或 DELETE /api/frames/:frameId' },
      { Allow: 'PATCH, DELETE' },
    );
  } catch (error) {
    const status = typeof (/** @type {any} */ (error)?.status) === 'number'
      ? /** @type {any} */ (error).status
      : 500;
    const code = typeof (/** @type {any} */ (error)?.code) === 'string'
      ? /** @type {any} */ (error).code
      : (status === 413 ? 'PAYLOAD_TOO_LARGE' : 'INTERNAL_ERROR');
    const message = status >= 500
      ? '本地 Frame 处理失败'
      : String(/** @type {any} */ (error)?.message ?? '请求处理失败');
    sendJson(ctx, status, { ok: false, code, message });
  }
}
