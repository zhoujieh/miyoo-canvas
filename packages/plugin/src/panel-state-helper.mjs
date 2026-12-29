// @ts-check
import path from 'node:path';

/**
 * 校验并规范化项目 slug，拒绝路径穿越与非法字符。
 * @param {unknown} raw
 * @returns {string | null}
 */
export function normalizeProjectSlug(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^\/+|\/+$/g, '');
  if (!trimmed || trimmed === '.' || trimmed === '..') return null;
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..') || trimmed.includes('\0')) {
    return null;
  }
  return trimmed;
}

/**
 * 规范化 `/api/status` 返回的挂载服务列表。
 * @param {unknown} rawServices
 */
export function normalizeServices(rawServices) {
  if (!Array.isArray(rawServices)) return [];
  return rawServices
    .filter((item) => item && typeof item === 'object')
    .map((item) => {
      const s = /** @type {Record<string, any>} */ (item);
      const id = typeof s.id === 'string' ? s.id : (typeof s.name === 'string' ? s.name : 'default');
      const label = typeof s.label === 'string' && s.label.trim()
        ? s.label.trim()
        : (typeof s.name === 'string' && s.name.trim() ? s.name.trim() : id);
      const proxy = s.proxy !== false;
      const origin = typeof s.origin === 'string' && s.origin ? s.origin : null;
      const proxyOrigin = typeof s.proxyOrigin === 'string' && s.proxyOrigin ? s.proxyOrigin : null;
      return {
        id,
        name: typeof s.name === 'string' && s.name.trim() ? s.name.trim() : id,
        label,
        proxy,
        status: proxy ? 'proxied' : 'direct',
        origin,
        proxyOrigin,
      };
    });
}

/**
 * 规范化 `/api/status` 返回的诊断告警摘要。
 * @param {unknown} rawDiagnostics
 */
export function normalizeDiagnostics(rawDiagnostics) {
  if (!Array.isArray(rawDiagnostics)) {
    return { count: 0, summary: null, items: [] };
  }
  const items = rawDiagnostics
    .filter((item) => item && typeof item === 'object')
    .map((item) => {
      const d = /** @type {Record<string, any>} */ (item);
      return {
        level: typeof d.level === 'string' ? d.level : 'warning',
        code: typeof d.code === 'string' ? d.code : 'UNKNOWN',
        path: typeof d.path === 'string' ? d.path : '/',
        message: typeof d.message === 'string' ? d.message : '',
      };
    });
  const firstMessage = items.find((item) => item.message)?.message ?? null;
  return {
    count: items.length,
    summary: firstMessage,
    items: items.slice(0, 5),
  };
}

/**
 * 规范化 `/api/status` 返回的项目列表。
 * @param {unknown} rawProjects
 */
export function normalizeProjects(rawProjects) {
  if (!Array.isArray(rawProjects)) return [];
  return rawProjects
    .filter((item) => item && typeof item === 'object')
    .map((item) => {
      const p = /** @type {Record<string, any>} */ (item);
      const slug = normalizeProjectSlug(p.slug);
      const projectDir = typeof p.projectDir === 'string' && p.projectDir ? p.projectDir : null;
      const fallbackTitle = projectDir ? path.basename(projectDir) : (slug || '未命名项目');
      return {
        slug: slug ?? undefined,
        title: typeof p.title === 'string' && p.title.trim() ? p.title.trim() : fallbackTitle,
        projectDir: projectDir ?? undefined,
        boardCount: typeof p.boardCount === 'number' && Number.isFinite(p.boardCount) ? p.boardCount : null,
        loaded: typeof p.loaded === 'boolean' ? p.loaded : undefined,
        url: typeof p.url === 'string' && p.url ? p.url : (slug ? `/${slug}/` : '/'),
      };
    });
}

/**
 * 轻量查询当前活跃项目的 `/<slug>/api/changes`，统计待处理/待验收修改单条数。
 * 失败或超时时静默回退 `null`，不阻塞面板加载。
 * @param {string} origin
 * @param {string | null | undefined} slug
 * @param {{ fetchImpl?: typeof fetch, timeoutMs?: number }} [options]
 * @returns {Promise<number | null>}
 */
export async function fetchPendingChangesCount(origin, slug, { fetchImpl = fetch, timeoutMs = 1200 } = {}) {
  const safeSlug = normalizeProjectSlug(slug);
  if (!origin || !safeSlug) return null;
  const base = origin.replace(/\/+$/, '');
  const url = `${base}/${encodeURIComponent(safeSlug)}/api/changes`;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Referer: `${base}/${encodeURIComponent(safeSlug)}/`,
      },
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!res?.ok) return null;
    const payload = await res.json();
    const items = payload?.data?.items;
    if (Array.isArray(items)) {
      return items.filter((item) => (
        item &&
        typeof item === 'object' &&
        item.status !== 'verified' &&
        item.removedFromSource !== true &&
        item.anchorState !== 'removed' &&
        !item.legacyResolved
      )).length;
    }
    const remaining = payload?.summary?.counts?.remaining;
    if (typeof remaining === 'number' && Number.isFinite(remaining)) {
      return Math.max(0, remaining);
    }
    return null;
  } catch {
    return null;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * 组装侧边栏 `PanelState` 数据结构。
 * @param {{
 *   status: any,
 *   port: number,
 *   origin: string,
 *   currentVersion: string,
 *   pluginKey: string,
 *   isDev: boolean,
 *   remoteState: Record<string, any>,
 *   updating: boolean,
 *   receipt: Record<string, any> | null,
 *   changelog?: Record<string, any> | null,
 *   pendingChangesCount?: number | null,
 * }} params
 */
export function buildPanelStatePayload({
  status,
  port,
  origin,
  currentVersion,
  pluginKey,
  isDev,
  remoteState,
  updating,
  receipt,
  changelog = null,
  pendingChangesCount = null,
}) {
  const projects = normalizeProjects(status?.projects);
  const slug = normalizeProjectSlug(status?.slug);
  const projectDir = typeof status?.projectDir === 'string' && status.projectDir ? status.projectDir : null;
  const activeProject = slug ? projects.find((item) => item.slug === slug) : undefined;
  const projectName = activeProject?.title || (projectDir ? path.basename(projectDir) : null);
  const boardCount = typeof status?.boardCount === 'number' && Number.isFinite(status.boardCount)
    ? status.boardCount
    : (typeof activeProject?.boardCount === 'number' ? activeProject.boardCount : null);

  return {
    currentVersion,
    pluginKey,
    isDev: Boolean(isDev),
    server: {
      ok: Boolean(status?.ok),
      port: typeof status?.port === 'number' ? status.port : port,
      origin: typeof status?.origin === 'string' && status.origin ? status.origin : origin,
      version: status?.version ?? null,
      pid: Number.isSafeInteger(status?.pid) ? status.pid : null,
      slug,
      projectDir,
      projectName,
      boardCount,
      pendingChangesCount: typeof pendingChangesCount === 'number' && Number.isFinite(pendingChangesCount)
        ? Math.max(0, pendingChangesCount)
        : null,
      services: normalizeServices(status?.services),
      diagnostics: normalizeDiagnostics(status?.diagnostics),
      projects,
    },
    remote: { ...remoteState },
    updating: Boolean(updating),
    receipt,
    ...(changelog ? { changelog } : {}),
  };
}
