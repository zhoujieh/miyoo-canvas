// @ts-check
import path from 'node:path';
import { extractWorktreePath } from './orca-workspace.mjs';
import { isPlainObject as isObject } from '../kernel/runtime-utils.mjs';

const PROJECT_TITLE_STOP_WORDS = new Set([
  'main', 'app', 'web', 'src', 'client', 'server', 'demo', 'test', 'dev', 'home',
  'project', 'repo', 'code', 'untitled', 'default', 'new', 'index', 'api', 'workspace',
  'admin', 'frontend', 'backend', 'docs', 'packages', 'apps',
  '项目', '默认', '测试', '示例', '前端', '后端', '代码', '工作区', '画布',
]);

/** @param {string} value */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** @param {unknown} raw */
export function normalizeBareChatId(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return '';
  return trimmed.startsWith('orca_session_id:') ? trimmed.slice('orca_session_id:'.length).trim() : trimmed;
}

/** @param {unknown} raw */
function parseChatActivityTs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

/** @param {unknown} rawPath */
export function normalizeComparableProjectPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
  const trimmed = rawPath.trim();
  if (!path.isAbsolute(trimmed)) return '';
  return path.resolve(trimmed).replace(/[\\/]+$/, '');
}

/** @param {unknown} raw @returns {string | null} */
function normalizeProjectMatchTerm(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase();
  if ([...cleaned].length < 3) return null;
  if (PROJECT_TITLE_STOP_WORDS.has(cleaned)) return null;
  return cleaned;
}

/** @param {string} titleLower @param {string} term */
function titleMatchesProjectTerm(titleLower, term) {
  if (!titleLower || !term) return false;
  if (/^[a-z0-9][a-z0-9._-]*$/.test(term)) {
    const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(term)}(?:$|[^a-z0-9])`, 'i');
    return re.test(titleLower);
  }
  return titleLower.startsWith(term) || titleLower.includes(term);
}

/**
 * 构造跨项目隔离的 Bot 项目频道短缓存键。
 * @param {{ environment?: any, selector: string, projectDir?: any, projectName?: any, preferredSessionIds?: any }} opts
 */
export function buildBotProjectChatCacheKey({ environment = null, selector, projectDir = null, projectName = null, preferredSessionIds = null }) {
  const envPart = environment && environment !== 'local' ? String(environment) : 'local';
  const dirPart = normalizeComparableProjectPath(projectDir);
  const namePart = typeof projectName === 'string' ? projectName.trim().toLowerCase() : '';
  const prefPart = Array.isArray(preferredSessionIds)
    ? [...new Set(preferredSessionIds.map(normalizeBareChatId).filter(Boolean))].sort().join(',')
    : '';
  return `${envPart}:${selector}:${dirPart}:${namePart}:${prefPart}`;
}

/**
 * 失效指定 Bot 会话关联的跨项目短缓存条目。
 * @param {Map<string, any>} cache
 * @param {{ environment?: any, selector: string, sessionId: string }} opts
 */
export function invalidateBotProjectChatCache(cache, { environment = null, selector, sessionId }) {
  const envPart = environment && environment !== 'local' ? String(environment) : 'local';
  const prefix = `${envPart}:${selector}:`;
  for (const [k, v] of cache.entries()) {
    if (k.startsWith(prefix) && v?.value?.sessionId === sessionId) cache.delete(k);
  }
}

/**
 * 基于真实 `orca bot chats --json` 列表按 4 级确定性优先级选择当前项目目标总管会话：
 * 1) 显式持久化项目会话命中（`preferredSessionIds`，仅限非关闭且非 Home 会话，按 `lastActivityAt` 最新）；
 * 2) 宿主结构化路径/工作区字段命中（`chat.worktreeId` / `chat.path` 匹配 `projectDir`）；
 * 3) 项目目录 basename / `projectName` 唯一标题匹配（非关闭且非 Home，长度 >= 3、忽略泛词、仅唯一命中 1 条才选中）；
 * 4) 安全回退 Home Chat（`home && homeOf === 'owner'` -> `home` -> 首个非关闭 -> 首条）。
 * @param {any[]} chats
 * @param {{ projectDir?: string | null, projectName?: string | null, preferredSessionIds?: string[] | null }} [opts]
 * @returns {{ chat: any | null, matchReason: 'preferred_session' | 'worktree_path' | 'unique_title' | 'home_fallback' | 'none' }}
 */
export function selectBotProjectChat(chats, { projectDir = null, projectName = null, preferredSessionIds = null } = {}) {
  const validChats = Array.isArray(chats)
    ? chats.filter((/** @type {any} */ c) => isObject(c) && typeof c.id === 'string' && c.id.trim())
    : [];
  if (!validChats.length) return { chat: null, matchReason: 'none' };
  const openChats = validChats.filter((/** @type {any} */ c) => !c.closed);
  const openNonHome = openChats.filter((/** @type {any} */ c) => c.home !== true);

  // 1) 显式持久化项目会话命中（仅非关闭且非 Home）
  const preferredSet = new Set(
    (Array.isArray(preferredSessionIds) ? preferredSessionIds : [])
      .map(normalizeBareChatId)
      .filter(Boolean),
  );
  if (preferredSet.size > 0 && openNonHome.length > 0) {
    const matchedPreferred = openNonHome
      .filter((/** @type {any} */ c) => preferredSet.has(normalizeBareChatId(c.id)))
      .sort((/** @type {any} */ a, /** @type {any} */ b) => parseChatActivityTs(b.lastActivityAt) - parseChatActivityTs(a.lastActivityAt));
    if (matchedPreferred.length > 0) {
      return { chat: matchedPreferred[0], matchReason: 'preferred_session' };
    }
  }

  // 2) 宿主结构化路径/工作区字段命中
  const targetDirNorm = normalizeComparableProjectPath(projectDir);
  if (targetDirNorm && openChats.length > 0) {
    const matchedByPath = openChats
      .filter((/** @type {any} */ c) => {
        const rawChatPath = (typeof c.path === 'string' && c.path.trim())
          ? c.path.trim()
          : (c.worktreeId ? extractWorktreePath(c.worktreeId) : null);
        return Boolean(rawChatPath && normalizeComparableProjectPath(rawChatPath) === targetDirNorm);
      })
      .sort((/** @type {any} */ a, /** @type {any} */ b) => parseChatActivityTs(b.lastActivityAt) - parseChatActivityTs(a.lastActivityAt));
    if (matchedByPath.length > 0) {
      return { chat: matchedByPath[0], matchReason: 'worktree_path' };
    }
  }

  // 3) 项目名唯一标题匹配（非关闭且非 Home，仅唯一命中 1 条）
  if (openNonHome.length > 0) {
    const dirBase = typeof projectDir === 'string' && projectDir.trim()
      ? path.basename(projectDir.trim().replace(/[\\/]+$/, ''))
      : '';
    const terms = [...new Set([normalizeProjectMatchTerm(dirBase), normalizeProjectMatchTerm(projectName)].filter(Boolean))];
    for (const term of terms) {
      const hits = openNonHome.filter((/** @type {any} */ c) => {
        const title = typeof c.title === 'string' ? c.title.trim().toLowerCase() : '';
        return Boolean(title && titleMatchesProjectTerm(title, /** @type {string} */ (term)));
      });
      if (hits.length === 1) {
        return { chat: hits[0], matchReason: 'unique_title' };
      }
      if (hits.length > 1) {
        break;
      }
    }
  }

  // 4) 安全回退 Home Chat
  const fallback = openChats.find((/** @type {any} */ c) => c.home === true && c.homeOf === 'owner')
    ?? openChats.find((/** @type {any} */ c) => c.home === true)
    ?? openChats[0]
    ?? validChats.find((/** @type {any} */ c) => c.home === true && c.homeOf === 'owner')
    ?? validChats.find((/** @type {any} */ c) => c.home === true)
    ?? validChats[0]
    ?? null;
  return { chat: fallback, matchReason: fallback ? 'home_fallback' : 'none' };
}
