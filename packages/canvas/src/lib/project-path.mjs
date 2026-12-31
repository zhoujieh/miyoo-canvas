// @ts-check

/**
 * @typedef {{ querySelector?: (selector: string) => { getAttribute?: (name: string) => string | null, setAttribute?: (name: string, value: string) => void } | null }} PageTokenDocumentLike
 */

/**
 * 从路径名解析项目 slug（形如 `/<slug>/...`）。
 * @param {string} [pathname]
 * @returns {string | null}
 */
export function projectSlugFromLocation(pathname = typeof window !== 'undefined' ? window.location.pathname : '/') {
  if (typeof pathname !== 'string' || pathname === '/') return null;
  const match = /^\/([^/]+)(?:\/|$)/.exec(pathname);
  return match ? decodeURIComponent(match[1]) : null;
}

/**
 * 计算项目路由前缀（形如 `/<encoded-slug>`，无项目时为空串）。
 * @param {string} [pathname]
 * @returns {string}
 */
export function projectBasePath(pathname) {
  const slug = projectSlugFromLocation(pathname);
  return slug ? '/' + encodeURIComponent(slug) : '';
}

/**
 * 为目标路径补齐当前项目前缀。
 * @param {string} targetPath
 * @param {string} [pathname]
 * @returns {string}
 */
export function projectUrl(targetPath, pathname = undefined) {
  const clean = targetPath.startsWith('/') ? targetPath : '/' + targetPath;
  return projectBasePath(pathname) + clean;
}

const PAGE_TOKEN_META_RE = /<meta\s+name=["']miyoo-page-token["']\s+content=["']([^"']+)["']/i;
let cachedPageToken = '';
/** @type {Promise<string> | null} */
let inflightTokenRefresh = null;

/**
 * @param {PageTokenDocumentLike | null | undefined} doc
 * @returns {boolean}
 */
function isDefaultGlobalDoc(doc) {
  return typeof document !== 'undefined' && doc === document;
}

/**
 * 读取当前页面内嵌或缓存的 `miyoo-page-token`。
 * @param {PageTokenDocumentLike | null} [doc]
 * @returns {string}
 */
export function readPageToken(doc = typeof document !== 'undefined' ? document : null) {
  if (doc && !isDefaultGlobalDoc(doc)) {
    return doc?.querySelector?.('meta[name="miyoo-page-token"]')?.getAttribute?.('content') || '';
  }
  return cachedPageToken
    || doc?.querySelector?.('meta[name="miyoo-page-token"]')?.getAttribute?.('content')
    || '';
}

/**
 * 写入新的 `miyoo-page-token` 至内存缓存与 `<meta>` 标签。
 * @param {unknown} token
 * @param {PageTokenDocumentLike | null} [doc]
 * @returns {string}
 */
export function setPageToken(token, doc = typeof document !== 'undefined' ? document : null) {
  const next = typeof token === 'string' ? token.trim() : '';
  if (!next) return '';
  if (!doc || isDefaultGlobalDoc(doc)) {
    cachedPageToken = next;
  }
  const meta = doc?.querySelector?.('meta[name="miyoo-page-token"]');
  if (meta && typeof meta.setAttribute === 'function') {
    meta.setAttribute('content', next);
  }
  return next;
}

/**
 * 从 HTML 文本中提取 `<meta name="miyoo-page-token">`。
 * @param {unknown} html
 * @returns {string}
 */
export function extractPageTokenFromHtml(html) {
  if (typeof html !== 'string' || !html) return '';
  const match = PAGE_TOKEN_META_RE.exec(html);
  return match?.[1]?.trim() || '';
}

/**
 * 判断响应状态与载荷是否属于页面令牌失效或缺失错误。
 * @param {number} status
 * @param {{ code?: unknown } | null | undefined} payload
 * @returns {boolean}
 */
export function isPageTokenError(status, payload) {
  if (status !== 403) return false;
  const code = payload?.code;
  return code === 'PAGE_TOKEN_INVALID' || code === 'PAGE_TOKEN_REQUIRED';
}

/**
 * 静默向同源项目根路径拉取最新 HTML 壳以续签 `miyoo-page-token`（并发去重、失败闭环）。
 * 严格保持同源与现有服务端鉴权边界，绝不引入免鉴权令牌接口。
 * @param {{
 *   fetchImpl?: typeof fetch | null,
 *   pathname?: string,
 *   doc?: PageTokenDocumentLike | null,
 * }} [options]
 * @returns {Promise<string>}
 */
export async function refreshPageToken({
  fetchImpl = typeof fetch === 'function' ? fetch : null,
  pathname,
  doc = typeof document !== 'undefined' ? document : null,
} = {}) {
  if (typeof fetchImpl !== 'function') return '';
  const useSharedInflight = fetchImpl === (typeof fetch === 'function' ? fetch : null) && (!doc || isDefaultGlobalDoc(doc));
  if (useSharedInflight && inflightTokenRefresh) {
    return inflightTokenRefresh;
  }
  const task = (async () => {
    try {
      const response = await fetchImpl(projectUrl('/', pathname), {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: {
          Accept: 'text/html',
          'X-Miyoo-Token-Refresh': '1',
        },
      });
      if (!response?.ok) return '';
      if (response.redirected && typeof window !== 'undefined' && response.url) {
        try {
          if (new URL(response.url, window.location.href).origin !== window.location.origin) return '';
        } catch {
          return '';
        }
      }
      const html = await response.text();
      const nextToken = extractPageTokenFromHtml(html);
      return nextToken ? setPageToken(nextToken, doc) : '';
    } catch {
      return '';
    } finally {
      if (useSharedInflight) inflightTokenRefresh = null;
    }
  })();
  if (useSharedInflight) inflightTokenRefresh = task;
  return task;
}

/**
 * 按需为请求头注入 `X-Miyoo-Page-Token`。
 * @param {Record<string, string>} [headers]
 * @param {PageTokenDocumentLike | null} [doc]
 * @returns {Record<string, string>}
 */
export function withPageTokenHeaders(headers = {}, doc = undefined) {
  const token = readPageToken(doc);
  return token ? { ...headers, 'X-Miyoo-Page-Token': token } : { ...headers };
}
