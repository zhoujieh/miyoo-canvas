// @ts-check
/**
 * 本地 Frame 管理 HTTP API 处理器：
 * - `POST /api/frames`：创建空白 HTML Frame
 * - `PATCH /api/frames/:frameId`：原子覆写样式与叶子文本
 * - `DELETE /api/frames/:frameId`：安全删除 Frame HTML
 * 强制校验同源与 PageToken（复用 `verifySameOriginAndPageToken`）。
 */

import { authorizeLocalProtectedRequest } from '../../security-public/local-trust-auth.mjs';
import { acquireProjectDocsLock } from '../../storage/mutation-coordinator.mjs';
import { appendOpLog } from '../../storage/sqlite-ledger.mjs';
import { readJsonBodyLimited } from '../../kernel/v14-routes.mjs';
import {
  createBlankFrameHtml,
  deleteFrameHtml,
  isValidFrameId,
  readFrameHtml,
  upsertFrameHtml,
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
 * 广播 Frame 变更至状态引擎并记入 SQLite op_log（异常不阻断主响应）。
 * @param {any} ctx
 * @param {{ op: string, action?: string, frameId: string, path?: string | null, etag?: string | null, deleted?: boolean, actorKind: 'human' | 'agent', actorId: string }} info
 */
function recordFrameMutationEvent(ctx, info) {
  const action = info.action ?? (info.op === 'frame_create' ? 'created' : info.op === 'frame_delete' ? 'deleted' : info.op === 'frame_restore' ? 'restored' : 'updated');
  const mutation = ctx.rt?.events?.notifyMutation?.({
    doc: 'frame',
    etag: info.etag ?? null,
    patch: {
      op: info.op,
      action,
      frameId: info.frameId,
      ...(info.path ? { path: info.path } : {}),
      ...(info.deleted !== undefined ? { deleted: info.deleted } : {}),
    },
  });
  const profileDir = ctx.profileDir ?? ctx.deps?.runtime?.resolveEffectiveProfileDir?.(ctx.meta) ?? null;
  if (!profileDir) return;
  try {
    appendOpLog(/** @type {any} */ ({
      projectDir: ctx.projectDir ?? ctx.meta?.projectDir ?? null,
      profileDir,
      actorKind: info.actorKind,
      actorId: info.actorId,
      rev: mutation?.rev ?? ctx.rt?.events?.getRev?.() ?? null,
      doc: 'frame',
      opType: info.op,
      sceneId: null,
      footprint: { frameIds: [info.frameId] },
      command: {
        op: info.op,
        frameId: info.frameId,
        ...(info.path ? { path: info.path } : {}),
        ...(info.etag !== undefined ? { etag: info.etag } : {}),
        ...(info.deleted !== undefined ? { deleted: info.deleted } : {}),
      },
    }));
  } catch { /* op_log 写入异常不阻断主写路径 */ }
}

/**
 * 处理 `PATCH /api/frames/:frameId`（支持节点样式/文本增量补丁与 `op: 'restore_html'` 全量恢复）。
 * @param {{ request?: { headers?: Record<string, unknown>, body?: unknown } }} ctx
 * @param {{ descDir: string, projectKey: string, frameId: string, actorKind: 'human' | 'agent', actorId: string }} meta
 */
async function handleFramePatchRequest(ctx, { descDir, projectKey, frameId, actorKind, actorId }) {
  const body = await readJsonOrDefault(ctx.request, MAX_PATCH_BODY_BYTES, false);
  const rawIfMatch = ctx.request?.headers?.['if-match'];
  const headerIfMatch = typeof rawIfMatch === 'string' && rawIfMatch.trim() ? rawIfMatch.trim() : null;
  const expectedEtag = headerIfMatch ?? (typeof body?.expectedEtag === 'string' && body.expectedEtag.trim() ? body.expectedEtag.trim() : null);
  if (body?.op === 'restore_html') {
    if (body.html === null) {
      const deleted = await acquireProjectDocsLock(projectKey, ['frames'], () => deleteFrameHtml(descDir, frameId));
      recordFrameMutationEvent(ctx, {
        op: 'frame_delete', action: 'deleted', frameId: deleted.frameId, etag: null, deleted: deleted.deleted, actorKind, actorId,
      });
      sendJson(ctx, 200, { ok: true, frameId: deleted.frameId, deleted: deleted.deleted, etag: null });
      return;
    }
    const restored = await acquireProjectDocsLock(projectKey, ['frames'], () => upsertFrameHtml(descDir, {
      frameId, html: body.html, ...(expectedEtag ? { expectedEtag } : {}),
    }));
    recordFrameMutationEvent(ctx, {
      op: 'frame_restore', action: 'restored', frameId: restored.frameId, path: restored.path, etag: restored.etag, actorKind, actorId,
    });
    sendJson(ctx, 200, { ok: true, frameId: restored.frameId, path: restored.path, etag: restored.etag }, { ETag: restored.etag });
    return;
  }
  const patched = await acquireProjectDocsLock(projectKey, ['frames'], () => patchFrameHtml(descDir, frameId, body, { expectedEtag }));
  recordFrameMutationEvent(ctx, {
    op: 'frame_patch', action: 'updated', frameId: patched.frameId, etag: patched.etag, actorKind, actorId,
  });
  sendJson(ctx, 200, patched, { ETag: patched.etag });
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
    requirePageToken: method !== 'GET',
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
  const projectKey = ctx.projectDir ?? ctx.meta?.projectDir ?? descDir;
  const authedAgent = /** @type {{ agentId?: string } | null | undefined} */ (auth.agent);
  const isAgentActor = Boolean(authedAgent || request?.headers?.['x-miyoo-agent-token'] || request?.headers?.['x-miyoo-mcp'] !== undefined);
  const actorKind = isAgentActor ? 'agent' : 'human';
  const actorId = authedAgent?.agentId ?? (isAgentActor ? 'mcp-agent' : 'local-owner');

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
      const created = await acquireProjectDocsLock(projectKey, ['frames'], () => createBlankFrameHtml(descDir, {
        ...(body.frameId !== undefined ? { frameId: body.frameId } : {}),
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.width !== undefined ? { width: body.width } : {}),
        ...(body.height !== undefined ? { height: body.height } : {}),
        ...(body.background !== undefined ? { background: body.background } : {}),
      }));
      recordFrameMutationEvent(ctx, {
        op: 'frame_create',
        frameId: created.frameId,
        path: created.path,
        etag: created.etag,
        actorKind,
        actorId,
      });
      sendJson(
        ctx,
        201,
        { ok: true, frameId: created.frameId, path: created.path, etag: created.etag },
        { ETag: created.etag },
      );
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

    if (method === 'GET') {
      const frame = await readFrameHtml(descDir, frameId);
      sendJson(
        ctx,
        200,
        { ok: true, frameId: frame.frameId, path: frame.path, etag: frame.etag, html: frame.html },
        { ETag: frame.etag },
      );
      return;
    }

    if (method === 'PATCH') {
      await handleFramePatchRequest(ctx, { descDir, projectKey, frameId, actorKind, actorId });
      return;
    }

    if (method === 'DELETE') {
      const deleted = await acquireProjectDocsLock(projectKey, ['frames'], () => deleteFrameHtml(descDir, frameId));
      recordFrameMutationEvent(ctx, {
        op: 'frame_delete',
        action: 'deleted',
        frameId: deleted.frameId,
        etag: null,
        deleted: deleted.deleted,
        actorKind,
        actorId,
      });
      sendJson(ctx, 200, { ok: true, frameId: deleted.frameId, deleted: deleted.deleted });
      return;
    }

    sendJson(
      ctx,
      405,
      { ok: false, code: 'METHOD_NOT_ALLOWED', message: '仅支持 GET、PATCH 或 DELETE /api/frames/:frameId' },
      { Allow: 'GET, PATCH, DELETE' },
    );
  } catch (error) {
    const err = /** @type {any} */ (error);
    const status = typeof err?.status === 'number' ? err.status : 500;
    const code = typeof err?.code === 'string'
      ? err.code
      : (status === 413 ? 'PAYLOAD_TOO_LARGE' : 'INTERNAL_ERROR');
    const message = status >= 500
      ? '本地 Frame 处理失败'
      : String(err?.message ?? '请求处理失败');
    const currentEtag = typeof err?.currentEtag === 'string' ? err.currentEtag : null;
    sendJson(
      ctx,
      status,
      { ok: false, code, message, ...(currentEtag ? { etag: currentEtag } : {}) },
      currentEtag ? { ETag: currentEtag } : undefined,
    );
  }
}
