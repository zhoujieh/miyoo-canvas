// @ts-check
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { disposeQuietly } from '@miyoo/schema/errors';
import { sanitizeOrcaCliErrorMessage, tryParseOrcaJson } from '../agents-host/orca-workspace.mjs';
import { within } from './project-location.mjs';
import { isPlainObject, resolveSafeCwd } from './runtime-utils.mjs';

const execFileAsync = promisify(execFile);

export const PROJECT_ICON_CACHE_TTL_MS = 60_000;
export const PROJECT_ICON_FAILURE_CACHE_TTL_MS = 15_000;
export const MAX_DATA_URL_IMAGE_BYTES = 256 * 1024;
export const MAX_LOCAL_ICON_BYTES = 2 * 1024 * 1024;
const MAX_REMOTE_ICON_URL_LEN = 2048;
const MAX_EMOJI_VALUE_LEN = 16;
const ORCA_REPO_LIST_TIMEOUT_MS = 4_000;
const DATA_IMAGE_URL_RE = /^data:(image\/(?:png|jpeg|jpg|webp|svg\+xml|x-icon|vnd\.microsoft\.icon));base64,([A-Za-z0-9+/=\s]+)$/i;

const ICON_MIME_BY_EXT = new Map([
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.ico', 'image/x-icon'],
]);

const CANVAS_ASSET_CANDIDATES = Object.freeze([
  'canvas/assets/icon.svg',
  'canvas/assets/icon.png',
  'canvas/assets/icon.webp',
  'canvas/assets/icon.ico',
  'canvas/assets/logo.svg',
  'canvas/assets/logo.png',
  'canvas/assets/logo.webp',
]);

const ROOT_ASSET_CANDIDATES = Object.freeze([
  'assets/icon-512.png',
  'assets/icon.svg',
  'assets/icon.png',
  'assets/icon.webp',
  'assets/logo.svg',
  'assets/logo.png',
  'assets/logo.webp',
  'public/logo.svg',
  'public/logo.png',
  'public/logo.webp',
  'public/icon-192.png',
  'public/apple-touch-icon.png',
  'public/favicon.svg',
  'public/favicon.png',
  'public/favicon.ico',
  'favicon.svg',
  'favicon.png',
  'favicon.ico',
]);

const SUBAPP_ROOTS = Object.freeze(['apps', 'packages']);
const SUBAPP_RELATIVE_CANDIDATES = Object.freeze([
  'public/logo.svg',
  'public/logo.png',
  'public/logo.webp',
  'public/favicon.svg',
  'public/favicon.png',
  'public/favicon.ico',
  'public/apple-touch-icon.png',
]);
const SKIPPED_SUBAPP_DIRS = new Set(['node_modules', '.git']);

/** @param {unknown} raw @param {number} [maxLen] */
function tailText(raw, maxLen = 160) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const lines = trimmed.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const tail = lines.at(-1) ?? trimmed;
  return sanitizeOrcaCliErrorMessage(tail, maxLen);
}

/**
 * 校验并归一化 Orca repoIcon：仅接受合规 base64 图片 data URL（<=256KB）、http(s) 图片 URL 或短 emoji。
 * @param {any} repoIcon
 */
export function parseOrcaRepoIcon(repoIcon) {
  if (!isPlainObject(repoIcon)) return null;
  const type = typeof repoIcon.type === 'string' ? repoIcon.type.trim().toLowerCase() : '';
  if (type === 'image' && typeof repoIcon.src === 'string') {
    const src = repoIcon.src.trim();
    if (!src) return null;
    const dataMatch = DATA_IMAGE_URL_RE.exec(src);
    if (dataMatch) {
      const mime = dataMatch[1].toLowerCase();
      const base64Body = dataMatch[2].replace(/\s+/g, '');
      if (!base64Body) return null;
      const decodedBytes = Buffer.from(base64Body, 'base64').byteLength;
      if (decodedBytes <= 0 || decodedBytes > MAX_DATA_URL_IMAGE_BYTES) return null;
      return { kind: 'url', url: `data:${mime};base64,${base64Body}`, source: 'orca' };
    }
    if (src.length <= MAX_REMOTE_ICON_URL_LEN) {
      try {
        const parsed = new URL(src);
        if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && !parsed.username && !parsed.password) {
          return { kind: 'url', url: parsed.toString(), source: 'orca' };
        }
      } catch {
        return null;
      }
    }
    return null;
  }
  if (type === 'emoji') {
    const rawValue = typeof repoIcon.value === 'string'
      ? repoIcon.value
      : (typeof repoIcon.emoji === 'string'
        ? repoIcon.emoji
        : (typeof repoIcon.src === 'string' ? repoIcon.src : ''));
    const value = rawValue.trim();
    if (!value || value.length > MAX_EMOJI_VALUE_LEN) return null;
    return { kind: 'emoji', value, source: 'orca' };
  }
  return null;
}

/** @param {any} payload @returns {any[]} */
function extractOrcaRepos(payload) {
  if (!isPlainObject(payload)) return [];
  if (Array.isArray(payload.result?.repos)) return payload.result.repos;
  if (Array.isArray(payload.repos)) return payload.repos;
  return [];
}

/**
 * 在 Orca 仓库列表中按 realpath 匹配 projectDir：精确路径优先，其次取拥有有效 repoIcon 的最深祖先目录。
 * @param {string} projectDir
 * @param {any[]} repos
 * @param {{ realpathImpl?: typeof realpath }} [options]
 */
export async function matchOrcaRepoIcon(projectDir, repos, { realpathImpl = realpath } = {}) {
  if (!projectDir || !Array.isArray(repos) || repos.length === 0) return null;
  let realProject;
  try {
    realProject = await realpathImpl(projectDir);
  } catch {
    return null;
  }
  let bestAncestor = null;
  let bestAncestorLen = -1;
  for (const repo of repos) {
    if (!isPlainObject(repo) || typeof repo.path !== 'string' || !repo.path.trim()) continue;
    const icon = parseOrcaRepoIcon(repo.repoIcon);
    if (!icon) continue;
    let realRepo;
    try {
      realRepo = await realpathImpl(repo.path);
    } catch {
      continue;
    }
    if (realRepo === realProject) {
      return icon;
    }
    if (within(realRepo, realProject) && realRepo.length > bestAncestorLen) {
      bestAncestor = icon;
      bestAncestorLen = realRepo.length;
    }
  }
  return bestAncestor;
}

/**
 * @param {string} realProjectDir
 * @param {string} relPath
 * @param {{ restrictDir?: string | null, lstatImpl?: typeof lstat, realpathImpl?: typeof realpath }} [options]
 */
async function resolveSafeLocalIcon(realProjectDir, relPath, {
  restrictDir = null,
  lstatImpl = lstat,
  realpathImpl = realpath,
} = {}) {
  const parts = relPath.split('/').filter(Boolean);
  if (parts.length === 0) return null;
  let current = realProjectDir;
  let lastStat = null;
  for (const part of parts) {
    if (part === '.' || part === '..' || /[\\\p{Cc}]/u.test(part)) return null;
    current = path.join(current, part);
    try {
      lastStat = await lstatImpl(current);
    } catch (error) {
      if (['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES'].includes(/** @type {any} */ (error)?.code)) return null;
      return null;
    }
    if (lastStat.isSymbolicLink()) return null;
  }
  if (!lastStat || !lastStat.isFile()) return null;
  if (lastStat.size <= 0 || lastStat.size > MAX_LOCAL_ICON_BYTES) return null;
  if (!within(realProjectDir, current)) return null;
  if (restrictDir && !within(restrictDir, current)) return null;
  let realTarget;
  try {
    realTarget = await realpathImpl(current);
  } catch {
    return null;
  }
  if (realTarget !== current || !within(realProjectDir, realTarget)) return null;
  if (restrictDir && !within(restrictDir, realTarget)) return null;
  const ext = path.extname(realTarget).toLowerCase();
  const mime = ICON_MIME_BY_EXT.get(ext);
  if (!mime) return null;
  return {
    kind: 'asset',
    filePath: realTarget,
    mime,
    isSvg: mime === 'image/svg+xml',
  };
}

/**
 * @param {string} realProjectDir
 * @param {{ readdirImpl?: typeof readdir, lstatImpl?: typeof lstat, realpathImpl?: typeof realpath }} [options]
 */
async function scanSubappIconCandidates(realProjectDir, {
  readdirImpl = readdir,
  lstatImpl = lstat,
  realpathImpl = realpath,
} = {}) {
  for (const root of SUBAPP_ROOTS) {
    const rootDir = path.join(realProjectDir, root);
    let rootStat;
    try {
      rootStat = await lstatImpl(rootDir);
    } catch {
      continue;
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) continue;
    let entries;
    try {
      entries = await readdirImpl(rootDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const subDirs = entries
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && !SKIPPED_SUBAPP_DIRS.has(entry.name))
      .map(entry => entry.name)
      .sort((a, b) => a.localeCompare(b));
    for (const subDir of subDirs) {
      for (const rel of SUBAPP_RELATIVE_CANDIDATES) {
        const hit = await resolveSafeLocalIcon(realProjectDir, `${root}/${subDir}/${rel}`, {
          lstatImpl,
          realpathImpl,
        });
        if (hit) return { ...hit, source: 'repo-asset' };
      }
    }
  }
  return null;
}

/**
 * @param {string} projectDir
 * @param {{ isPublicReview?: boolean, lstatImpl?: typeof lstat, realpathImpl?: typeof realpath, readdirImpl?: typeof readdir }} [options]
 */
async function scanProjectBrandIcon(projectDir, {
  isPublicReview = false,
  lstatImpl = lstat,
  realpathImpl = realpath,
  readdirImpl = readdir,
} = {}) {
  let realProjectDir;
  try {
    realProjectDir = await realpathImpl(projectDir);
  } catch {
    return null;
  }
  const canvasAssetsDir = path.join(realProjectDir, 'canvas', 'assets');
  for (const rel of CANVAS_ASSET_CANDIDATES) {
    const hit = await resolveSafeLocalIcon(realProjectDir, rel, {
      restrictDir: isPublicReview ? canvasAssetsDir : null,
      lstatImpl,
      realpathImpl,
    });
    if (hit) return { ...hit, source: 'canvas-asset' };
  }
  if (isPublicReview) return null;
  for (const rel of ROOT_ASSET_CANDIDATES) {
    const hit = await resolveSafeLocalIcon(realProjectDir, rel, {
      lstatImpl,
      realpathImpl,
    });
    if (hit) return { ...hit, source: 'repo-asset' };
  }
  return scanSubappIconCandidates(realProjectDir, {
    readdirImpl,
    lstatImpl,
    realpathImpl,
  });
}

/**
 * @param {any} resolved
 * @param {string | null} [slug]
 */
function toPublicIconMeta(resolved, slug = null) {
  if (!resolved) return null;
  if (resolved.kind === 'url') {
    return { kind: 'url', url: resolved.url, source: resolved.source };
  }
  if (resolved.kind === 'emoji') {
    return { kind: 'emoji', value: resolved.value, source: resolved.source };
  }
  if (resolved.kind === 'asset') {
    const url = slug ? `/${encodeURIComponent(slug)}/api/project-icon` : 'api/project-icon';
    return { kind: 'asset', url, source: resolved.source };
  }
  return null;
}

/**
 * 创建带内存缓存（默认 TTL 60s）的项目图标解析器，支持本地 Orca repoIcon 与仓内品牌资产兜底。
 * @param {{ execFileImpl?: any, orcaBin?: string, timeoutMs?: number, cacheTtlMs?: number, failureCacheTtlMs?: number, realpathImpl?: typeof realpath, lstatImpl?: typeof lstat, readdirImpl?: typeof readdir, nowFn?: () => number, warnFn?: (message: string) => void }} [options]
 */
export function createProjectIconResolver({
  execFileImpl = execFileAsync,
  orcaBin = process.env.ORCA_CLI_COMMAND?.trim() || 'orca',
  timeoutMs = ORCA_REPO_LIST_TIMEOUT_MS,
  cacheTtlMs = PROJECT_ICON_CACHE_TTL_MS,
  failureCacheTtlMs = PROJECT_ICON_FAILURE_CACHE_TTL_MS,
  realpathImpl = realpath,
  lstatImpl = lstat,
  readdirImpl = readdir,
  nowFn = () => Date.now(),
  warnFn = message => console.warn(message),
} = {}) {
  /** @type {Map<string, { value: any, expiresAt: number }>} */
  const projectCache = new Map();
  /** @type {{ repos: any[], expiresAt: number } | null} */
  let repoListCache = null;
  /** @type {Promise<any[]> | null} */
  let repoListInflight = null;

  async function loadOrcaRepos() {
    const now = nowFn();
    if (repoListCache && repoListCache.expiresAt > now) {
      return repoListCache.repos;
    }
    if (repoListInflight) return repoListInflight;
    repoListInflight = (async () => {
      try {
        const cwd = resolveSafeCwd(undefined);
        const opts = cwd ? { timeout: timeoutMs, cwd } : { timeout: timeoutMs };
        const result = await execFileImpl(orcaBin, ['repo', 'list', '--json'], opts);
        const parsed = tryParseOrcaJson(result?.stdout ?? '');
        if (!parsed || parsed.ok === false) {
          const errDetail = tailText(result?.stderr || parsed?.error?.message || parsed?.message || '返回格式无效');
          warnFn(`[miyoo-server] 读取 Orca 项目图标列表失败，已降级为仓内资源扫描: ${errDetail}`);
          repoListCache = { repos: [], expiresAt: nowFn() + failureCacheTtlMs };
          return [];
        }
        const repos = extractOrcaRepos(parsed);
        repoListCache = { repos, expiresAt: nowFn() + cacheTtlMs };
        return repos;
      } catch (error) {
        const err = /** @type {any} */ (error);
        const errDetail = tailText(err?.stderr || err?.message || String(error));
        warnFn(`[miyoo-server] 调用 Orca CLI 获取项目图标失败，已降级为仓内资源扫描: ${errDetail}`);
        repoListCache = { repos: [], expiresAt: nowFn() + failureCacheTtlMs };
        return [];
      } finally {
        repoListInflight = null;
      }
    })();
    return repoListInflight;
  }

  /** @param {{ projectDir?: string, isPublicReview?: boolean }} [params] */
  async function resolve({ projectDir, isPublicReview = false } = {}) {
    if (typeof projectDir !== 'string' || !projectDir.trim()) return null;
    const key = `${isPublicReview ? 'public' : 'local'}:${projectDir}`;
    const now = nowFn();
    const cached = projectCache.get(key);
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }
    let resolved = null;
    if (!isPublicReview) {
      const repos = await loadOrcaRepos();
      resolved = await matchOrcaRepoIcon(projectDir, repos, { realpathImpl });
    }
    if (!resolved) {
      resolved = await scanProjectBrandIcon(projectDir, {
        isPublicReview,
        lstatImpl,
        realpathImpl,
        readdirImpl,
      });
    }
    projectCache.set(key, { value: resolved, expiresAt: nowFn() + cacheTtlMs });
    return resolved;
  }

  /** @param {{ projectDir?: string, slug?: string | null, isPublicReview?: boolean }} [params] */
  async function resolveMeta({ projectDir, slug = null, isPublicReview = false } = {}) {
    const resolved = await resolve({ projectDir, isPublicReview });
    return toPublicIconMeta(resolved, slug);
  }

  return {
    resolve,
    resolveMeta,
    clearCache() {
      projectCache.clear();
      repoListCache = null;
    },
  };
}

/**
 * 安全只读输出本地命中的项目图标文件（防 symlink 穿越、防路径泄露、SVG 强制 sandbox CSP）。
 * @param {any} request
 * @param {any} response
 * @param {{ projectDir: string, isPublicReview?: boolean, resolver?: any, send: any, realpathImpl?: typeof realpath, lstatImpl?: typeof lstat, openImpl?: typeof open }} options
 */
export async function serveProjectIcon(request, response, {
  projectDir,
  isPublicReview = false,
  resolver,
  send,
  realpathImpl = realpath,
  lstatImpl = lstat,
  openImpl = open,
}) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return send(response, 405, '请求方法不受支持', { Allow: 'GET, HEAD' });
  }
  const resolved = await resolver?.resolve?.({ projectDir, isPublicReview });
  if (!resolved || resolved.kind !== 'asset' || !resolved.filePath) {
    return send(response, 404, '项目图标不存在');
  }
  let realProjectDir;
  try {
    realProjectDir = await realpathImpl(projectDir);
  } catch {
    return send(response, 404, '项目图标不存在');
  }
  const restrictDir = isPublicReview ? path.join(realProjectDir, 'canvas', 'assets') : realProjectDir;
  if (!within(restrictDir, resolved.filePath)) {
    return send(response, 403, '图标路径无效');
  }
  let handle;
  try {
    const preStat = await lstatImpl(resolved.filePath);
    if (preStat.isSymbolicLink() || !preStat.isFile()) {
      return send(response, 403, '图标路径无效');
    }
    handle = await openImpl(resolved.filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = await handle.stat();
    const named = await lstatImpl(resolved.filePath);
    const realFile = await realpathImpl(resolved.filePath);
    if (
      !opened.isFile() ||
      opened.size <= 0 ||
      opened.size > MAX_LOCAL_ICON_BYTES ||
      named.isSymbolicLink() ||
      named.dev !== opened.dev ||
      named.ino !== opened.ino ||
      realFile !== resolved.filePath ||
      !within(restrictDir, realFile)
    ) {
      await handle.close();
      return send(response, 403, '图标路径无效');
    }
    const headers = {
      'Content-Type': resolved.mime,
      'Content-Length': String(opened.size),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=60',
      ...(resolved.isSvg ? { 'Content-Security-Policy': "sandbox; default-src 'none'" } : {}),
    };
    if (request.method === 'HEAD') {
      await handle.close();
      response.writeHead(200, headers);
      return response.end();
    }
    response.writeHead(200, headers);
    await pipeline(handle.createReadStream(), response);
    return undefined;
  } catch (error) {
    await disposeQuietly(handle?.close?.());
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(/** @type {any} */ (error)?.code)) {
      return send(response, 404, '项目图标不存在');
    }
    throw error;
  }
}
