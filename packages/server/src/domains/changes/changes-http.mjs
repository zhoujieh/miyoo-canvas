// @ts-check
import { StoreError } from '@miyoo/schema';
import { defaultOrcaDirectManager } from '../agents-host/orca-direct.mjs';
import { authorizeLocalProtectedRequest } from '../security-public/local-trust-auth.mjs';
import { isSameOriginUrl as isValidSameOriginReferer } from '../security-public/security-gateway.mjs';

const MiB = 1024 ** 2;

/** @param {{ reject: any }} deps */
export function createChangesHttpHelpers({ reject }) {
  async function readChangesJsonBody(/** @type {any} */ request, maxBytes = MiB) {
    const contentType = request.headers['content-type'] ?? '';
    if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(contentType)) {
      reject(415, 'CONTENT_TYPE_UNSUPPORTED', '请求体必须是 application/json');
    }
    if (Number(request.headers['content-length']) > maxBytes) {
      reject(413, 'BODY_TOO_LARGE', '请求体过大');
    }
    const chunks = [];
    let length = 0;
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      length += chunk.length;
      if (length > maxBytes) reject(413, 'BODY_TOO_LARGE', '请求体过大');
      chunks.push(chunk);
    }
    try {
      const raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
      return JSON.parse(raw);
    } catch {
      reject(422, 'PATCH_INVALID', '请求体不是有效的 UTF-8 JSON');
    }
  }

  function parseChangesIfMatch(/** @type {any} */ headerValue) {
    const match = /^(?:"([a-f0-9]{64}|missing)")$/.exec(headerValue ?? '');
    if (!match) return reject(428, 'ETAG_REQUIRED', 'If-Match 必须携带文件 ETag');
    return match[1] === 'missing' ? null : match[1];
  }

  /** @param {any} request @param {string} origin @param {{ forbidAgentHeader?: boolean, verifyPageToken?: any, verifyControlToken?: ((token: string) => boolean) | null, verifyAgentToken?: ((token: string) => unknown) | null, requirePageToken?: boolean }} [opts] */
  function assertBrowserWriteAuthorized(request, origin, {
    forbidAgentHeader = false,
    verifyPageToken,
    verifyControlToken = null,
    verifyAgentToken = null,
    requirePageToken = true,
  } = {}) {
    if (forbidAgentHeader && (
      request.headers['x-miyoo-agent'] !== undefined
      || request.headers['x-miyoo-mcp'] !== undefined
    )) {
      reject(403, 'AGENT_HEADER_FORBIDDEN', 'Agent 身份头无权触发人工通知或核验操作');
    }
    const headers = request.headers ?? {};
    const hasControlOrAgent = headers['x-miyoo-control-token'] !== undefined
      || (!forbidAgentHeader && headers['x-miyoo-agent-token'] !== undefined);
    if (hasControlOrAgent) {
      const auth = authorizeLocalProtectedRequest(request, origin, {
        verifyControlToken,
        verifyAgentToken: forbidAgentHeader ? null : verifyAgentToken,
        allowAgentToken: !forbidAgentHeader,
        verifyPageToken,
        requirePageToken,
        forbidAgentHeaders: forbidAgentHeader,
      });
      if (!auth.ok) reject(auth.status, auth.body.code, auth.body.message);
      return;
    }
    if (request.headers.origin !== origin) {
      reject(403, 'ORIGIN_FORBIDDEN', 'Origin 不匹配');
    }
    const fetchSite = request.headers['sec-fetch-site'];
    if (fetchSite !== undefined && fetchSite !== 'same-origin') {
      reject(403, 'CROSS_SITE_FORBIDDEN', '禁止跨站调用修改单写入接口');
    }
    if (!isValidSameOriginReferer(request.headers.referer, origin)) {
      reject(403, 'ORIGIN_FORBIDDEN', 'Referer 来源不匹配');
    }
    const hasBrowserSignals = fetchSite !== undefined
      || request.headers['sec-fetch-mode'] !== undefined
      || request.headers.referer !== undefined;
    const pageToken = request.headers['x-miyoo-page-token'];
    if (typeof verifyPageToken === 'function' && (requirePageToken || hasBrowserSignals || pageToken !== undefined)) {
      if (typeof pageToken !== 'string' || !pageToken) {
        reject(403, 'PAGE_TOKEN_REQUIRED', '缺少可信画布页面令牌，请刷新主画布后重试');
      }
      if (!verifyPageToken(pageToken)) {
        reject(403, 'PAGE_TOKEN_INVALID', '可信画布页面令牌无效或已过期，请刷新主画布后重试');
      }
    }
  }

  return { readChangesJsonBody, parseChangesIfMatch, assertBrowserWriteAuthorized };
}

const POST_ONLY_PATHS = new Set([
  '/api/changes/notify', '/api/changes/retry', '/api/changes/supersede',
  '/api/changes/recall', '/api/changes/verify', '/api/changes/mark-handled', '/api/changes/force-dismiss',
]);

/** @param {any} deps */
export function createChangesHttpHandler(deps) {
  const {
    ChangesError,
    reject,
    readChangesJsonBody,
    parseChangesIfMatch,
    assertBrowserWriteAuthorized,
    loadChangeSheet,
    mutateChangeSheetDrafts,
    notifyChanges,
    retryBatchDelivery,
    supersedeUnconfirmedBatch,
    recallChangeItems,
    verifyChangeItems,
    markChangeItemsHandled,
    forceDismissChangeItems,
  } = deps;

  /**
   * HTTP 修改单路由处理器。
   */
  /** @param {any} request @param {Record<string, any>} opts */
  return async function handleChangesRequest(request, {
    pathname, origin, projectDir, profileDir, hostAdapter, serverInstanceId = null,
    verifyPageToken, verifyControlToken = null, verifyAgentToken = null, requirePageToken = true,
    onMutated, onDirectSettled = null, hasActiveSseClients = null, onObserverUpdate = null,
    onSessionReplaced = null, media = null, connectedAgents = [], presenceHub = null,
    askUserHub = null, miyooHomeDir = null, directManager = defaultOrcaDirectManager,
  }) {
    try {
      const authOpts = (/** @type {boolean} */ forbidAgentHeader) => ({
        forbidAgentHeader, verifyPageToken, verifyControlToken, verifyAgentToken, requirePageToken,
      });
      if (pathname === '/api/changes' && request.method === 'GET') {
        const fetchSite = request.headers['sec-fetch-site'];
        if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
          reject(403, 'CROSS_SITE_FORBIDDEN', '禁止跨站读取修改单');
        }
        if (!isValidSameOriginReferer(request.headers.referer, origin)) {
          reject(403, 'ORIGIN_FORBIDDEN', 'Referer 来源不匹配');
        }
        const data = await loadChangeSheet({ projectDir, profileDir, miyooHomeDir, serverInstanceId, connectedAgents, hostAdapter, presenceHub, directManager });
        return { status: 200, body: data };
      }

      if (pathname === '/api/changes' && request.method === 'PATCH') {
        assertBrowserWriteAuthorized(request, origin, authOpts(false));
        const expectedEtag = parseChangesIfMatch(request.headers['if-match']);
        const body = await readChangesJsonBody(request);
        const result = await mutateChangeSheetDrafts({ projectDir, profileDir, expectedEtag, body, connectedAgents });
        onMutated?.({ doc: 'changes', etag: result?.etag, patch: { op: body?.op ?? 'patch' } });
        return { status: 200, body: result };
      }

      if (pathname === '/api/changes/notify' && request.method === 'POST') {
        assertBrowserWriteAuthorized(request, origin, authOpts(true));
        const body = await readChangesJsonBody(request);
        const result = await notifyChanges({ projectDir, profileDir, body, hostAdapter, serverInstanceId, connectedAgents, presenceHub, onMutated, onDirectSettled, hasActiveSseClients, onObserverUpdate, onSessionReplaced, media, directManager, miyooHomeDir });
        onMutated?.({ doc: 'changes', etag: result?.etag, patch: { op: 'notify', batchId: result?.batchId ?? null } });
        return { status: result.statusCode, body: result };
      }

      if (pathname === '/api/changes/retry' && request.method === 'POST') {
        assertBrowserWriteAuthorized(request, origin, authOpts(true));
        const body = await readChangesJsonBody(request);
        const result = await retryBatchDelivery({ projectDir, profileDir, body, hostAdapter, serverInstanceId, connectedAgents, presenceHub, onMutated, onDirectSettled, hasActiveSseClients, onObserverUpdate, media, directManager });
        onMutated?.({ doc: 'changes', etag: result?.etag, patch: { op: 'retry', batchId: result?.batchId ?? null } });
        return { status: result.statusCode, body: result };
      }

      if (pathname === '/api/changes/supersede' && request.method === 'POST') {
        assertBrowserWriteAuthorized(request, origin, authOpts(true));
        const result = await supersedeUnconfirmedBatch({
          projectDir, profileDir, expectedEtag: parseChangesIfMatch(request.headers['if-match']),
          body: await readChangesJsonBody(request), hostAdapter, serverInstanceId, connectedAgents, presenceHub, onMutated, onDirectSettled,
        });
        onMutated?.({ doc: 'changes', etag: result?.etag, patch: { op: 'supersede' } });
        return { status: result.statusCode, body: result };
      }
      if (pathname === '/api/changes/recall' && request.method === 'POST') {
        assertBrowserWriteAuthorized(request, origin, authOpts(true));
        const result = await recallChangeItems({
          projectDir, profileDir, expectedEtag: parseChangesIfMatch(request.headers['if-match']),
          body: await readChangesJsonBody(request), hostAdapter, serverInstanceId, connectedAgents, presenceHub,
        });
        onMutated?.({ doc: 'changes', etag: result?.etag, patch: { op: 'recall', recalledIds: result?.recalledIds ?? [] } });
        return { status: result.statusCode, body: result };
      }

      if (pathname === '/api/changes/verify' && request.method === 'POST') {
        assertBrowserWriteAuthorized(request, origin, authOpts(true));
        const expectedEtag = parseChangesIfMatch(request.headers['if-match']);
        const body = await readChangesJsonBody(request);
        const result = await verifyChangeItems({ projectDir, profileDir, expectedEtag, body, hostAdapter, askUserHub, connectedAgents, presenceHub });
        onMutated?.({ doc: 'changes', etag: result?.etag, patch: { op: 'verify', verifiedIds: result?.verifiedIds ?? [] }, checkAnnotations: true });
        return { status: 200, body: result };
      }

      if (pathname === '/api/changes/mark-handled' && request.method === 'POST') {
        assertBrowserWriteAuthorized(request, origin, authOpts(true));
        const result = await markChangeItemsHandled({ projectDir, profileDir, expectedEtag: parseChangesIfMatch(request.headers['if-match']), body: await readChangesJsonBody(request), connectedAgents, presenceHub });
        onMutated?.({ doc: 'changes', etag: result?.etag, patch: { op: 'mark-handled' } });
        return { status: 200, body: result };
      }
      if (pathname === '/api/changes/force-dismiss' && request.method === 'POST') {
        assertBrowserWriteAuthorized(request, origin, authOpts(true));
        const result = await forceDismissChangeItems({ projectDir, profileDir, expectedEtag: parseChangesIfMatch(request.headers['if-match']), body: await readChangesJsonBody(request), connectedAgents, presenceHub });
        onMutated?.({ doc: 'changes', etag: result?.etag, patch: { op: 'force-dismiss', dismissedIds: result?.dismissedIds ?? [] }, checkAnnotations: true });
        return { status: 200, body: result };
      }
      if (pathname === '/api/changes') {
        return { status: 405, headers: { Allow: 'GET, PATCH' }, body: { message: '请求方法不受支持' } };
      }
      if (POST_ONLY_PATHS.has(pathname)) {
        return { status: 405, headers: { Allow: 'POST' }, body: { message: '请求方法不受支持' } };
      }
      return { status: 404, body: { message: '修改单路径不存在' } };
    } catch (error) {
      if (error instanceof ChangesError) {
        const ce = /** @type {any} */ (error);
        return {
          status: ce.status,
          ...(ce.status === 413 && { headers: { Connection: 'close' } }),
          body: {
            code: ce.code,
            message: ce.message,
            ...(ce.reason !== undefined && { reason: ce.reason }),
            ...(ce.deliveryState !== undefined && { deliveryState: ce.deliveryState }),
            ...(ce.batchId !== undefined && { batchId: ce.batchId }),
            ...(ce.payloadHash !== undefined && { payloadHash: ce.payloadHash }),
            ...(ce.items !== undefined && { items: ce.items }),
            ...(ce.diagnostics !== undefined && { diagnostics: ce.diagnostics }),
          },
        };
      }
      if (error instanceof StoreError && error.code === 'ETAG_CONFLICT') {
        let latest = null;
        try {
          latest = await loadChangeSheet({ projectDir, profileDir, serverInstanceId, connectedAgents, hostAdapter, presenceHub });
        } catch (reloadErr) {
          console.warn('[miyoo-changes-http] 冲突后读取最新修改单失败:', /** @type {Error} */ (reloadErr)?.message ?? reloadErr);
        }
        return {
          status: 409,
          body: {
            code: 'ETAG_CONFLICT',
            message: error.message,
            etag: latest?.etag ?? /** @type {any} */ (error).currentEtag ?? null,
            ...(latest && { data: latest.data, summary: latest.summary }),
          },
        };
      }
      if (error instanceof StoreError && error.code !== 'LOCK_TIMEOUT') {
        return { status: 422, body: { code: error.code, message: error.message } };
      }
      throw error;
    }
  };
}
