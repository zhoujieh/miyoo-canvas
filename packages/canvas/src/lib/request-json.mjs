// @ts-check
import { isPageTokenError, projectUrl, refreshPageToken, withPageTokenHeaders } from '../canvas/project-path.mjs';

export { isPageTokenError };

/**
 * @typedef {Error & { status?: number, code?: string, payload?: any }} HttpJsonError
 */

/**
 * 安全解析 HTTP JSON 响应体，非 JSON 响应回退为空对象。
 * @param {Response} response
 * @returns {Promise<any>}
 */
async function safeParseJsonBody(response) {
  try {
    return await response.json();
  } catch {
    return {};
  }
}

/**
 * 组装 JSON 请求头：按需附带 Content-Type、If-Match 与 X-Miyoo-Page-Token。
 * 页面令牌读取与注入统一经 project-path.mjs 的 withPageTokenHeaders。
 * @param {{
 *   headers?: Record<string, string>,
 *   etag?: string | null,
 *   hasJsonBody?: boolean,
 *   withPageToken?: boolean,
 *   doc?: Document | null,
 * }} [options]
 * @returns {Record<string, string>}
 */
export function buildJsonHeaders({
  headers = {},
  etag,
  hasJsonBody = false,
  withPageToken = false,
  doc,
} = {}) {
  const merged = { ...headers };
  if (hasJsonBody && !Object.keys(merged).some(key => key.toLowerCase() === 'content-type')) {
    merged['Content-Type'] = 'application/json';
  }
  if (etag !== undefined) {
    merged['If-Match'] = `"${etag ?? 'missing'}"`;
  }
  return withPageToken ? withPageTokenHeaders(merged, doc) : merged;
}

/**
 * 解析 JSON 响应体；非 2xx 时抛出携带 status / code / payload 的 Error。
 * @param {Response} response
 * @param {{ fallbackMessage?: string }} [options]
 * @returns {Promise<any>}
 */
export async function readJsonResponse(response, { fallbackMessage } = {}) {
  const payload = await safeParseJsonBody(response);
  if (!response.ok) {
    const message = payload?.message
      || payload?.diagnostics?.[0]?.message
      || fallbackMessage
      || `请求失败（HTTP ${response.status}）`;
    /** @type {HttpJsonError} */
    const error = new Error(message);
    error.status = response.status;
    error.code = payload?.code;
    error.payload = payload;
    throw error;
  }
  return payload;
}

/**
 * @param {unknown} body
 * @returns {string | undefined}
 */
function serializeRequestBody(body) {
  if (body === undefined) return undefined;
  return typeof body === 'string' ? body : JSON.stringify(body);
}

/**
 * @typedef {object} RequestJsonOptions
 * @property {string} [method]
 * @property {Record<string, string>} [headers]
 * @property {unknown} [body]
 * @property {string | null} [etag]
 * @property {boolean} [withPageToken]
 * @property {boolean} [autoRefreshPageToken]
 * @property {AbortSignal} [signal]
 * @property {Document | null} [doc]
 * @property {string} [pathname]
 * @property {typeof fetch} [fetchImpl]
 * @property {boolean} [_pageTokenRetried]
 * @property {string} [fallbackMessage]
 */

/**
 * 发起项目前缀下的 JSON HTTP 请求，不主动抛出业务错误，返回 { response, payload, ok, status }。
 * @param {string} targetPath
 * @param {RequestJsonOptions} [options]
 * @returns {Promise<{ response: Response, payload: any, ok: boolean, status: number }>}
 */
export async function requestJsonResponse(targetPath, {
  method = 'GET',
  headers = {},
  body,
  etag,
  withPageToken = false,
  autoRefreshPageToken = true,
  signal,
  doc,
  pathname,
  fetchImpl = fetch,
  _pageTokenRetried = false,
} = {}) {
  const hasJsonBody = body !== undefined;
  const resolvedHeaders = buildJsonHeaders({ headers, etag, hasJsonBody, withPageToken, doc });
  const serialized = serializeRequestBody(body);
  const url = projectUrl(targetPath, pathname);
  const isPlainGet = method === 'GET'
    && serialized === undefined
    && !signal
    && Object.keys(resolvedHeaders).length === 0;
  const response = isPlainGet
    ? await fetchImpl(url)
    : await fetchImpl(url, {
        method,
        headers: resolvedHeaders,
        ...(serialized !== undefined ? { body: serialized } : {}),
        ...(signal ? { signal } : {}),
      });
  const payload = await safeParseJsonBody(response);
  if (
    withPageToken
    && autoRefreshPageToken
    && !_pageTokenRetried
    && isPageTokenError(response.status, payload)
  ) {
    const refreshed = await refreshPageToken(/** @type {any} */ ({ fetchImpl, pathname, doc }));
    if (refreshed) {
      return requestJsonResponse(targetPath, {
        method,
        headers: { ...headers, 'X-Miyoo-Page-Token': refreshed },
        body,
        etag,
        withPageToken,
        autoRefreshPageToken,
        signal,
        doc,
        pathname,
        fetchImpl,
        _pageTokenRetried: true,
      });
    }
  }
  return { response, payload, ok: response.ok, status: response.status };
}

/**
 * 发起项目前缀下的 JSON HTTP 请求，非 2xx 时抛出携带 status / code / payload 的 Error。
 * @param {string} targetPath
 * @param {RequestJsonOptions} [options]
 * @returns {Promise<any>}
 */
export async function requestJson(targetPath, { fallbackMessage, ...options } = {}) {
  const { payload, ok, status } = await requestJsonResponse(targetPath, options);
  if (!ok) {
    const message = payload?.message
      || payload?.diagnostics?.[0]?.message
      || fallbackMessage
      || `请求失败（HTTP ${status}）`;
    /** @type {HttpJsonError} */
    const error = new Error(message);
    error.status = status;
    error.code = payload?.code;
    error.payload = payload;
    throw error;
  }
  return payload;
}
