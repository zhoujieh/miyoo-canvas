// @ts-check
export function projectSlugFromLocation(/** @type {any} */ pathname = typeof window !== 'undefined' ? window.location.pathname : '/') {
  if (typeof pathname !== 'string' || pathname === '/') return null;
  const match = /^\/([^/]+)(?:\/|$)/.exec(pathname);
  return match ? decodeURIComponent(match[1]) : null;
}

export function projectBasePath(/** @type {any} */ pathname) {
  const slug = projectSlugFromLocation(pathname);
  return slug ? '/' + encodeURIComponent(slug) : '';
}

export function projectUrl(/** @type {any} */ targetPath, /** @type {any} */ pathname = undefined) {
  const clean = targetPath.startsWith('/') ? targetPath : '/' + targetPath;
  return projectBasePath(pathname) + clean;
}

const PAGE_TOKEN_META_RE = /<meta\s+name=["']miyoo-page-token["']\s+content=["']([^"']+)["']/i;
let cachedPageToken = '';
/** @type {any} */
let inflightTokenRefresh = null;

function isDefaultGlobalDoc(/** @type {any} */ doc) {
  return typeof document !== 'undefined' && doc === document;
}

export function readPageToken(/** @type {any} */ doc = typeof document !== 'undefined' ? document : null) {
  if (doc && !isDefaultGlobalDoc(doc)) {
    return doc?.querySelector?.('meta[name="miyoo-page-token"]')?.getAttribute?.('content') || '';
  }
  return cachedPageToken
    || doc?.querySelector?.('meta[name="miyoo-page-token"]')?.getAttribute?.('content')
    || '';
}

export function setPageToken(/** @type {any} */ token, /** @type {any} */ doc = typeof document !== 'undefined' ? document : null) {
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

export function extractPageTokenFromHtml(/** @type {any} */ html) {
  if (typeof html !== 'string' || !html) return '';
  const match = PAGE_TOKEN_META_RE.exec(html);
  return match?.[1]?.trim() || '';
}

export function isPageTokenError(/** @type {any} */ status, /** @type {any} */ payload) {
  if (status !== 403) return false;
  const code = payload?.code;
  return code === 'PAGE_TOKEN_INVALID' || code === 'PAGE_TOKEN_REQUIRED';
}

/**
 * 静默向同源项目根路径拉取最新 HTML 壳以续签 `miyoo-page-token`（并发去重、失败闭环）。
 * 严格保持同源与现有服务端鉴权边界，绝不引入免鉴权令牌接口。
 */
export async function refreshPageToken(/** @type {any} */ {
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

export function withPageTokenHeaders(/** @type {any} */ headers = {}, /** @type {any} */ doc = undefined) {
  const token = readPageToken(doc);
  return token ? { ...headers, 'X-Miyoo-Page-Token': token } : { ...headers };
}
