// @ts-check
import { watch } from 'node:fs';
import path from 'node:path';
import {
  getComponentLibraryWatchTargets,
  readComponentAssetFile,
  readComponentDocFile,
  readComponentLibraryFrameOrigins,
  readComponentLibraryState,
  writeComponentLibraryState,
} from './component-library-store.mjs';
import { authorizeLocalProtectedRequest } from '../security-public/local-trust-auth.mjs';
import { scrubHostPaths } from '../security-public/security-gateway.mjs';

export const COMPONENT_LIBRARY_RECOMMENDATION_TTL_MS = 30 * 60 * 1000;
const MAX_LIBRARY_BODY_BYTES = 2 * 1024 * 1024;
const MAX_RECOMMEND_BODY_BYTES = 64 * 1024;
const WATCH_DEBOUNCE_MS = 80;
/** @type {string[]} */
const PUBLIC_HOST_PATH_DIRS = [];
export const COMPONENT_LIBRARY_ROUTE_IDS = Object.freeze([
  'component-library',
  'component-library-recommend',
  'component-library-doc',
  'component-library-asset',
]);

/** 内存瞬态推荐状态容器（TTL 30 分钟，零磁盘写入，绝不污染 Git 或共享库）。 */
export function createComponentLibraryRecommendations() {
  /** @type {{ query: string, items: Array<{ componentId: string, reason?: string }>, updatedAt: string, expiresAt: number } | null} */
  let current = null;
  return {
    get(nowMs = Date.now()) {
      if (!current || nowMs >= current.expiresAt) {
        current = null;
        return null;
      }
      return { query: current.query, items: current.items, updatedAt: current.updatedAt };
    },
    /** @param {{ query?: unknown, items?: unknown, nowMs?: number }} input */
    set({ query = '', items = [], nowMs = Date.now() }) {
      const safeQuery = typeof query === 'string' ? query.trim().slice(0, 500) : '';
      const rawItems = Array.isArray(items) ? items : [];
      /** @type {Array<{ componentId: string, reason?: string }>} */
      const normalized = [];
      for (const item of rawItems.slice(0, 20)) {
        const componentId = typeof item?.componentId === 'string' ? item.componentId.trim().slice(0, 80) : '';
        if (!componentId) continue;
        const reason = typeof item?.reason === 'string' ? item.reason.trim().slice(0, 240) : '';
        normalized.push(reason ? { componentId, reason } : { componentId });
      }
      const updatedAt = new Date(nowMs).toISOString();
      current = { query: safeQuery, items: normalized, updatedAt, expiresAt: nowMs + COMPONENT_LIBRARY_RECOMMENDATION_TTL_MS };
      return { query: current.query, items: current.items, updatedAt };
    },
    clear() { current = null; },
  };
}

/**
 * 父目录非递归 `fs.watch` 监听器（按 `filename === basename` 精确过滤 + 80ms 防抖），
 * 防止原子 `rename` 失联与大仓 `recursive: true` 爆 FD。
 * @param {(payload: { kind: 'library', updatedAt: string, file: string }) => void} onChange
 */
export function createComponentLibraryWatcher(onChange) {
  /** @type {Map<string, { watcher: import('node:fs').FSWatcher, names: Set<string> }>} */
  const watchersByDir = new Map();
  /** @type {NodeJS.Timeout | null} */
  let debounceTimer = null;
  let lastChangedFile = '';
  let closed = false;

  const schedule = (/** @type {string} */ fullPath) => {
    if (closed) return;
    lastChangedFile = fullPath;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (!closed) onChange({ kind: 'library', updatedAt: new Date().toISOString(), file: lastChangedFile });
    }, WATCH_DEBOUNCE_MS);
    debounceTimer.unref?.();
  };

  /** @param {string[]} filePaths */
  const bind = filePaths => {
    if (closed) return;
    /** @type {Map<string, Set<string>>} */
    const nextByDir = new Map();
    for (const filePath of filePaths) {
      if (typeof filePath !== 'string' || !filePath) continue;
      const dir = path.dirname(filePath);
      const base = path.basename(filePath);
      let set = nextByDir.get(dir);
      if (!set) { set = new Set(); nextByDir.set(dir, set); }
      set.add(base);
    }
    for (const [dir, entry] of watchersByDir) {
      const nextNames = nextByDir.get(dir);
      if (!nextNames) {
        try { entry.watcher.close(); } catch { /* 忽略已关闭监听器 */ }
        watchersByDir.delete(dir);
      } else entry.names = nextNames;
    }
    for (const [dir, names] of nextByDir) {
      if (watchersByDir.has(dir)) continue;
      try {
        /** @type {{ watcher: import('node:fs').FSWatcher, names: Set<string> }} */
        const entry = { watcher: /** @type {any} */ (null), names };
        entry.watcher = watch(dir, { persistent: false }, (_eventType, rawName) => {
          const fileName = typeof rawName === 'string' ? rawName : (rawName ? String(rawName) : '');
          if (fileName && entry.names.has(fileName)) schedule(path.join(dir, fileName));
        });
        entry.watcher.on('error', () => {
          try { entry.watcher.close(); } catch { /* 忽略错误后关闭 */ }
          watchersByDir.delete(dir);
        });
        watchersByDir.set(dir, entry);
      } catch { /* 父目录尚不存在时允许静默跳过 */ }
    }
  };

  const close = () => {
    closed = true;
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
    for (const entry of watchersByDir.values()) {
      try { entry.watcher.close(); } catch { /* 忽略 */ }
    }
    watchersByDir.clear();
  };

  return { bind, close };
}

/**
 * 封装组件库事件桥（SSE 广播 + 父目录监听绑定/释放 + CSP origin 汇总），供 `server-events.mjs` 复用。
 * @param {{ descDir: string, profileDir: string | null, resolveProfileDir?: (() => string | null) | null, miyooHomeDir?: string, isPublicReview: boolean, broadcast: (msg: string) => void }} opts
 */
export function createComponentLibraryEventBridge({ descDir, profileDir, resolveProfileDir = null, miyooHomeDir, isPublicReview, broadcast }) {
  const formatEvent = (/** @type {any} */ state) => 'event: component-library\ndata: ' + JSON.stringify(state) + '\n\n';
  const watcher = createComponentLibraryWatcher(payload => broadcast(formatEvent(payload)));
  return {
    async prime() {
      const targets = await getComponentLibraryWatchTargets({
        descDir, profileDir: resolveProfileDir?.() ?? profileDir, miyooHomeDir, isPublicReview,
      }).catch(() => ({ files: [] }));
      watcher.bind(targets.files);
    },
    /** @param {any} payload */
    emit(payload) {
      if (!payload || typeof payload !== 'object') return;
      if (payload.kind === 'recommendation') {
        if (isPublicReview) return;
        broadcast(formatEvent({
          kind: 'recommendation',
          query: typeof payload.query === 'string' ? payload.query : '',
          items: Array.isArray(payload.items) ? payload.items : [],
          updatedAt: typeof payload.updatedAt === 'string' ? payload.updatedAt : new Date().toISOString(),
        }));
        return;
      }
      broadcast(formatEvent({
        kind: 'library',
        updatedAt: typeof payload.updatedAt === 'string' ? payload.updatedAt : new Date().toISOString(),
        ...(Number.isInteger(payload.revision) ? { revision: payload.revision } : {}),
      }));
    },
    /** @param {string[]} files */
    rebind: files => watcher.bind(files),
    getFrameOrigins: () => readComponentLibraryFrameOrigins({
      descDir, profileDir: resolveProfileDir?.() ?? profileDir, miyooHomeDir, isPublicReview,
    }),
    /** @param {string} baseSources */
    async buildFrameSources(baseSources) {
      const extras = await readComponentLibraryFrameOrigins({
        descDir, profileDir: resolveProfileDir?.() ?? profileDir, miyooHomeDir, isPublicReview,
      });
      const existing = baseSources && baseSources !== "'none'" ? baseSources.split(/\s+/).filter(Boolean) : [];
      const wildcards = isPublicReview ? [] : ['https:'];
      return [...new Set([...existing, ...extras, ...wildcards])].join(' ') || "'none'";
    },
    close: () => watcher.close(),
  };
}

/** @param {any} value @param {string[]} knownDirs @returns {any} */
function scrubPublicStrings(value, knownDirs) {
  if (typeof value === 'string') return scrubHostPaths(value, knownDirs);
  if (Array.isArray(value)) return value.map(item => scrubPublicStrings(item, knownDirs));
  if (value && typeof value === 'object') {
    /** @type {Record<string, any>} */
    const out = {};
    for (const [key, entry] of Object.entries(value)) out[key] = scrubPublicStrings(entry, knownDirs);
    return out;
  }
  return value;
}

/** @param {string} subpath */
export function matchComponentLibraryRoute(subpath) {
  return subpath === '/api/component-library'
    || subpath === '/api/component-library/recommend'
    || subpath === '/api/component-library/doc'
    || subpath === '/api/component-library/asset';
}

/** @param {any} request @param {string} origin @param {{ isPublicReview?: boolean, verifyPageToken?: any, verifyControlToken?: any, verifyAgentToken?: ((token: string) => unknown) | null }} options */
function authorizeWrite(request, origin, { isPublicReview, verifyPageToken, verifyControlToken, verifyAgentToken }) {
  if (isPublicReview) return { status: 403, body: { code: 'PUBLIC_FORBIDDEN', message: '公网评审模式只读，禁止修改组件库' } };
  const auth = authorizeLocalProtectedRequest(request, origin, {
    verifyControlToken,
    verifyAgentToken,
    verifyPageToken,
    requirePageToken: true,
    allowFetchSiteNone: true,
    crossSiteMessage: '禁止跨站修改组件库',
  });
  return auth.ok ? null : { status: auth.status, body: auth.body };
}

/** @param {any} request @param {string} origin */
function rejectCrossSiteGet(request, origin) {
  if (request.headers?.['sec-fetch-site'] === 'cross-site') {
    return { status: 403, body: { code: 'CROSS_SITE_FORBIDDEN', message: '禁止跨站访问组件库接口' } };
  }
  const reqOrigin = request.headers?.origin;
  if (typeof reqOrigin === 'string' && reqOrigin && reqOrigin !== origin) {
    return { status: 403, body: { code: 'ORIGIN_MISMATCH', message: 'Origin 不匹配' } };
  }
  return null;
}

/** @param {any} request @param {string} rawSearch */
function parseSearchParams(request, rawSearch) {
  if (typeof rawSearch === 'string' && rawSearch) return new URLSearchParams(rawSearch.replace(/^\?/, ''));
  const rawUrl = typeof request.url === 'string' ? request.url : '';
  const qIdx = rawUrl.indexOf('?');
  return new URLSearchParams(qIdx >= 0 ? rawUrl.slice(qIdx + 1) : '');
}

/** @param {any} ctx */
async function handleGetDocRoute({ request, rawSearch, origin, descDir, profileDir, miyooHomeDir, isPublicReview }) {
  if (isPublicReview) return { status: 403, body: { code: 'PUBLIC_FORBIDDEN', message: '公网评审模式禁止读取本地组件文档' } };
  const crossSiteErr = rejectCrossSiteGet(request, origin);
  if (crossSiteErr) return crossSiteErr;
  const componentId = parseSearchParams(request, rawSearch).get('componentId')?.trim() ?? '';
  if (!componentId) return { status: 400, body: { code: 'MISSING_COMPONENT_ID', message: '缺少 componentId 参数' } };
  const state = await readComponentLibraryState({ descDir, profileDir, miyooHomeDir, isPublicReview: false });
  if (!state.repoMounted || !state.localMount?.repoPath) {
    return { status: 404, body: { code: 'REPO_UNMOUNTED', message: '当前本机未挂载组件库源码目录' } };
  }
  const comp = state.library?.components?.find((/** @type {any} */ c) => c.id === componentId);
  if (!comp?.docFile) return { status: 404, body: { code: 'DOC_NOT_FOUND', message: '未找到该组件关联的 docFile' } };
  const doc = await readComponentDocFile(state.localMount.repoPath, comp.docFile);
  if (!doc.ok) {
    const err = /** @type {any} */ (doc);
    return { status: err.code === 'NOT_FOUND' ? 404 : 403, body: { code: err.code, message: err.message } };
  }
  return { status: 200, body: { ...doc, componentId } };
}

/** @param {any} ctx */
async function handleGetAssetRoute({ request, rawSearch, origin, descDir, profileDir, miyooHomeDir, isPublicReview }) {
  if (isPublicReview) return { status: 403, body: { code: 'PUBLIC_FORBIDDEN', message: '公网评审模式禁止读取本地组件图片' } };
  const crossSiteErr = rejectCrossSiteGet(request, origin);
  if (crossSiteErr) return crossSiteErr;
  const relPath = parseSearchParams(request, rawSearch).get('path')?.trim() ?? '';
  if (!relPath) return { status: 400, body: { code: 'MISSING_PATH', message: '缺少 path 参数' } };
  const state = await readComponentLibraryState({ descDir, profileDir, miyooHomeDir, isPublicReview: false });
  if (!state.repoMounted || !state.localMount?.repoPath) {
    return { status: 404, body: { code: 'REPO_UNMOUNTED', message: '当前本机未挂载组件库源码目录' } };
  }
  const asset = await readComponentAssetFile(state.localMount.repoPath, relPath);
  if (!asset.ok) {
    const err = /** @type {any} */ (asset);
    return { status: err.code === 'NOT_FOUND' ? 404 : err.code === 'TOO_LARGE' ? 413 : 403, body: { code: err.code, message: err.message } };
  }
  const okAsset = /** @type {any} */ (asset);
  return {
    status: 200,
    raw: true,
    headers: {
      'Content-Type': okAsset.mime,
      'Content-Security-Policy': "sandbox; default-src 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    },
    body: okAsset.buffer,
  };
}

/**
 * @param {any} request
 * @param {{
 *   subpath: string,
 *   rawSearch?: string,
 *   origin: string,
 *   descDir: string,
 *   profileDir?: string | null,
 *   miyooHomeDir?: string,
 *   isPublicReview?: boolean,
 *   verifyPageToken?: any,
 *   verifyControlToken?: any,
 *   verifyAgentToken?: ((token: string) => unknown) | null,
 *   readJson?: any,
 *   recommendations?: ReturnType<typeof createComponentLibraryRecommendations> | null,
 *   onUpdated?: ((payload: any) => void) | null,
 *   onWatchTargetsChanged?: ((files: string[]) => void) | null,
 *   knownDirs?: string[],
 * }} options
 */
export async function handleComponentLibraryRoute(request, {
  subpath, rawSearch = '', origin, descDir, profileDir = null, miyooHomeDir,
  isPublicReview = false, verifyPageToken = null, verifyControlToken = null, verifyAgentToken = null,
  readJson = null, recommendations = null, onUpdated = null,
  onWatchTargetsChanged = null, knownDirs = PUBLIC_HOST_PATH_DIRS,
}) {
  if (!matchComponentLibraryRoute(subpath)) return null;

  if (subpath === '/api/component-library' && request.method === 'GET') {
    const crossSiteErr = rejectCrossSiteGet(request, origin);
    if (crossSiteErr) return crossSiteErr;
    const state = await readComponentLibraryState({ descDir, profileDir, miyooHomeDir, isPublicReview });
    const body = {
      ok: true, library: state.library, repoMounted: state.repoMounted,
      mountStatus: state.mountStatus, allowedFrameOrigins: state.allowedFrameOrigins,
      recommendation: recommendations?.get() ?? null,
    };
    return { status: 200, body: isPublicReview ? scrubPublicStrings(body, knownDirs) : body };
  }

  if (subpath === '/api/component-library' && request.method === 'PUT') {
    const denied = authorizeWrite(request, origin, { isPublicReview, verifyPageToken, verifyControlToken, verifyAgentToken });
    if (denied) return denied;
    let payload;
    try { payload = await readJson(request, MAX_LIBRARY_BODY_BYTES); } catch (error) {
      return /** @type {any} */ (error)?.status === 413
        ? { status: 413, body: { code: 'PAYLOAD_TOO_LARGE', message: '组件库内容过大' } }
        : { status: 400, body: { code: 'INVALID_JSON', message: '请求体不是有效 JSON' } };
    }
    const result = await writeComponentLibraryState({
      descDir, profileDir, miyooHomeDir, localMount: payload?.localMount, library: payload?.library,
      merge: payload?.merge !== false, removeComponentIds: Array.isArray(payload?.removeComponentIds) ? payload.removeComponentIds : [],
    });
    if (!result.ok) {
      const unsupported = result.code === 'SCHEMA_VERSION_UNSUPPORTED';
      return {
        status: unsupported ? 409 : 400,
        body: { code: unsupported ? 'SCHEMA_VERSION_UNSUPPORTED' : 'VALIDATION_FAILED', message: result.errors.join('；'), errors: result.errors },
      };
    }
    if (typeof onWatchTargetsChanged === 'function') {
      const targets = await getComponentLibraryWatchTargets({ descDir, profileDir, miyooHomeDir, isPublicReview: false });
      onWatchTargetsChanged(targets.files);
    }
    onUpdated?.({ kind: 'library', updatedAt: result.updatedAt, revision: result.revision });
    return {
      status: 200,
      body: { ok: true, library: result.state.library, repoMounted: result.state.repoMounted, mountStatus: result.state.mountStatus, allowedFrameOrigins: result.state.allowedFrameOrigins },
    };
  }

  if (subpath === '/api/component-library/recommend' && request.method === 'POST') {
    const denied = authorizeWrite(request, origin, { isPublicReview, verifyPageToken, verifyControlToken, verifyAgentToken });
    if (denied) return denied;
    let payload;
    try { payload = await readJson(request, MAX_RECOMMEND_BODY_BYTES); } catch (error) {
      return /** @type {any} */ (error)?.status === 413
        ? { status: 413, body: { code: 'PAYLOAD_TOO_LARGE', message: '推荐载荷过大' } }
        : { status: 400, body: { code: 'INVALID_JSON', message: '请求体不是有效 JSON' } };
    }
    if (!Array.isArray(payload?.items)) return { status: 400, body: { code: 'VALIDATION_FAILED', message: 'items 必须是数组' } };
    const rec = (recommendations ?? createComponentLibraryRecommendations()).set({ query: payload.query, items: payload.items });
    onUpdated?.({ kind: 'recommendation', query: rec.query, items: rec.items, updatedAt: rec.updatedAt });
    return { status: 200, body: { ok: true, recommendation: rec } };
  }

  if (subpath === '/api/component-library/doc' && request.method === 'GET') {
    return handleGetDocRoute({ request, rawSearch, origin, descDir, profileDir, miyooHomeDir, isPublicReview });
  }
  if (subpath === '/api/component-library/asset' && request.method === 'GET') {
    return handleGetAssetRoute({ request, rawSearch, origin, descDir, profileDir, miyooHomeDir, isPublicReview });
  }
  if (isPublicReview) return { status: 403, body: { code: 'PUBLIC_FORBIDDEN', message: '公网评审模式禁止访问该接口' } };
  const allow = subpath === '/api/component-library' ? 'GET, PUT' : subpath === '/api/component-library/recommend' ? 'POST' : 'GET';
  return { status: 405, headers: { Allow: allow }, body: { code: 'METHOD_NOT_ALLOWED', message: '请求方法不受支持' } };
}
