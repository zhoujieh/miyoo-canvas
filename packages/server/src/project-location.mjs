// @ts-check
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { RESERVED_SERVICE_IDS, SERVICE_ID_PATTERN, SLUG_PATTERN } from '@miyoo/schema/board-subdomain';
import { ignoreExpectedError } from '@miyoo/schema/errors';

const EXPECTED_FS_CODES = ['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP'];

/**
 * @param {string} base
 * @param {string} target
 * @returns {boolean}
 */
export function within(base, target) {
  const relative = path.relative(base, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

const execFileAsync = promisify(execFile);
const projectIdPattern = SERVICE_ID_PATTERN;
const reservedIds = RESERVED_SERVICE_IDS;

export const SLUG_MIN_LENGTH = 2;
export const SLUG_MAX_LENGTH = 24;
export { SLUG_PATTERN };
export const RESERVED_SLUGS = new Set([
  'api', 'assets', 'ui', '__miyoo', 'projects', 'status', 'health', 'settings', 'static',
  'admin', 'favicon.ico', 'robots.txt', 'canvas', 'www', 'miyoo', 'localhost',
]);

/** @param {unknown} raw @returns {string} */
export function normalizeSlugSegment(raw) {
  return String(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * @param {string} slug
 * @param {number} [maxLen]
 * @returns {string}
 */
export function truncateSlug(slug, maxLen = SLUG_MAX_LENGTH) {
  if (typeof slug !== 'string') return '';
  if (slug.length <= maxLen) return slug.replace(/^-+|-+$/g, '');
  const slice = slug.slice(0, maxLen);
  if (slug[maxLen] && slug[maxLen] !== '-') {
    const lastDash = slice.lastIndexOf('-');
    if (lastDash >= SLUG_MIN_LENGTH) {
      const boundary = slice.slice(0, lastDash).replace(/^-+|-+$/g, '');
      if (boundary.length >= 5) return boundary;
    }
  }
  return slice.replace(/^-+|-+$/g, '');
}

/** @param {unknown} slug @returns {slug is string} */
export function isValidSlug(slug) {
  return typeof slug === 'string' &&
    slug.length >= SLUG_MIN_LENGTH &&
    slug.length <= SLUG_MAX_LENGTH &&
    !slug.includes('.') &&
    !slug.includes('--') &&
    !slug.startsWith('xn-') &&
    SLUG_PATTERN.test(slug) &&
    !RESERVED_SLUGS.has(slug);
}

/**
 * @param {string} projectDir
 * @param {string | undefined} [explicitSlug]
 * @returns {string}
 */
export function deriveBaseSlug(projectDir, explicitSlug) {
  if (explicitSlug !== undefined) {
    if (!isValidSlug(explicitSlug)) {
      throw new Error(
        `项目短名无效「${explicitSlug}」：须为 2–24 个小写字母/数字/单连字符，不能以 xn- 开头，不能含 -- 或 .，也不能使用保留词`,
      );
    }
    return explicitSlug;
  }
  const rawName = path.basename(path.resolve(projectDir));
  let base = normalizeSlugSegment(rawName);
  if (base.length < SLUG_MIN_LENGTH) {
    throw new Error(
      `项目目录名「${rawName}」清洗后不足 ${SLUG_MIN_LENGTH} 个英文/数字字符，请在 miyoo_init_project 传入英文短名 slug（2–24 个小写字母/数字/连字符）`,
    );
  }
  if (base.startsWith('xn-')) {
    base = 'p-' + base;
  }
  base = truncateSlug(base, SLUG_MAX_LENGTH);
  if (RESERVED_SLUGS.has(base)) {
    base = truncateSlug(base, SLUG_MAX_LENGTH - 4) + '-app';
  }
  if (!isValidSlug(base)) {
    throw new Error(
      `项目目录名「${rawName}」无法生成合法短名，请在 miyoo_init_project 传入英文短名 slug`,
    );
  }
  return base;
}

export const DEFAULT_SERVER_PORT = 47631;

/** @param {string | undefined} [overrideHome] @returns {string} */
export function miyooHome(overrideHome) {
  return path.resolve(overrideHome || process.env.MIYOO_HOME || path.join(os.homedir(), '.miyoo'));
}

/** @param {string | undefined} [overrideHome] @returns {string} */
export function runtimeDir(overrideHome) {
  return path.join(miyooHome(overrideHome), 'runtime');
}

/**
 * @param {number} [port]
 * @param {string | undefined} [overrideHome]
 * @returns {string}
 */
export function lockFilePath(port = DEFAULT_SERVER_PORT, overrideHome) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('锁文件端口无效：' + port);
  }
  return path.join(runtimeDir(overrideHome), `server.${port}.lock`);
}

/** @param {string | undefined} [overrideHome] @returns {string} */
export function recentProjectsFilePath(overrideHome) {
  return path.join(miyooHome(overrideHome), 'recent-projects.json');
}

/** @param {string | undefined} [overrideHome] @returns {string} */
export function legacyLockFilePath(overrideHome) {
  return path.join(runtimeDir(overrideHome), 'server.lock');
}

/** @param {string | undefined} [overrideHome] @returns {string} */
export function legacyProbeLockFilePath(overrideHome) {
  return path.join(runtimeDir(overrideHome), 'detached.lock');
}

/** @param {string} mainRoot @returns {string} */
export function projectIdFor(mainRoot) {
  const normalized = path.resolve(mainRoot);
  const hash8 = createHash('sha256').update(normalized).digest('hex').slice(0, 8);
  let slug = path.basename(normalized)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!slug) slug = 'proj';
  if (slug.startsWith('xn-')) slug = 'p-' + slug;
  slug = slug.slice(0, 21).replace(/-+$/g, '') || 'proj';
  const id = `${slug}-${hash8}`;
  if (!projectIdPattern.test(id) || reservedIds.has(id) || id.length > 30) {
    return `proj-${hash8}`;
  }
  return id;
}

/**
 * @param {string} projectId
 * @param {string | undefined} [overrideHome]
 * @returns {string}
 */
export function profileDirFor(projectId, overrideHome) {
  if (typeof projectId !== 'string' || !projectIdPattern.test(projectId) || reservedIds.has(projectId) || projectId.length > 30) {
    throw new Error('项目 ID 无效：' + projectId);
  }
  return path.join(miyooHome(overrideHome), 'projects', projectId);
}

const BROAD_SYSTEM_DIRS = new Set([
  '/tmp',
  '/private/tmp',
  '/var',
  '/private/var',
  '/Users',
  '/home',
  '/Volumes',
  '/opt',
  '/etc',
  '/private/etc',
  '/usr',
]);

/**
 * 判断目录是否为系统根、宽泛公共目录或用户家目录及其祖先。
 * @param {string} dir
 * @param {string} [homeDir]
 * @returns {Promise<boolean>}
 */
export async function isBroadSystemOrHomeDir(dir, homeDir = os.homedir()) {
  if (typeof dir !== 'string' || !dir.trim()) return true;
  const dirResolved = path.resolve(dir);
  const dirReal = await realpath(dirResolved).catch(() => dirResolved);
  if (dirReal === path.parse(dirReal).root) return true;
  if (BROAD_SYSTEM_DIRS.has(dirResolved) || BROAD_SYSTEM_DIRS.has(dirReal)) return true;

  if (typeof homeDir === 'string' && homeDir.trim()) {
    const homeResolved = path.resolve(homeDir);
    const homeReal = await realpath(homeResolved).catch(() => homeResolved);
    if (within(dirReal, homeReal) || within(dirResolved, homeResolved)) return true;
  }

  const tmpResolved = path.resolve(os.tmpdir());
  const tmpReal = await realpath(tmpResolved).catch(() => tmpResolved);
  if (within(dirReal, tmpReal) || within(dirResolved, tmpResolved)) return true;

  return false;
}

/** @param {string} dir */
async function hasCanvasManifest(dir) {
  try {
    const entry = await lstat(path.join(dir, 'canvas', 'canvas.json'));
    return entry.isFile();
  } catch {
    return false;
  }
}

/**
 * 从 `startDir` 向上逐级查找最近包含 `canvas/canvas.json` 的项目根目录。
 * 遇到文件系统根目录、`$HOME` 或宽泛系统目录（如 `/Users`、`/tmp`、`/var`）时立即停止，防越界劫持。
 * @param {string} startDir
 * @param {{ homeDir?: string, stopAt?: string | null }} [options]
 * @returns {Promise<string | null>}
 */
export async function findNearestCanvasProjectRoot(startDir, { homeDir = os.homedir(), stopAt = null } = {}) {
  if (typeof startDir !== 'string' || !startDir.trim()) return null;
  let curr = await realpath(path.resolve(startDir)).catch(() => path.resolve(startDir));
  const stopReal = typeof stopAt === 'string' && stopAt.trim()
    ? await realpath(path.resolve(stopAt)).catch(() => path.resolve(stopAt))
    : null;
  for (let depth = 0; depth < 64; depth += 1) {
    if (stopReal && curr === stopReal) return null;
    if (await isBroadSystemOrHomeDir(curr, homeDir)) return null;
    if (await hasCanvasManifest(curr)) return curr;
    const parent = path.dirname(curr);
    if (!parent || parent === curr) break;
    curr = parent;
  }
  return null;
}

/**
 * @param {string} targetDir
 * @returns {Promise<{ ok: true, mainReal: string, toplevelReal: string, isWorktree: boolean } | { ok: false, notice: string }>}
 */
async function resolveGitRoot(targetDir) {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', targetDir, 'rev-parse', '--git-common-dir', '--is-bare-repository', '--is-inside-work-tree'],
      { timeout: 5000 },
    );
    const lines = stdout.trim().split(/\r?\n/);
    if (lines.length < 3) {
      return { ok: false, notice: 'Git 信息不完整，已回退到当前目录' };
    }
    const [rawCommonDir, isBare, insideWorkTree] = lines;
    if (isBare === 'true' || insideWorkTree !== 'true') {
      return { ok: false, notice: '检测到裸仓或非工作树目录，已回退到当前目录' };
    }
    const { stdout: rawToplevelOut } = await execFileAsync(
      'git',
      ['-C', targetDir, 'rev-parse', '--show-toplevel'],
      { timeout: 5000 },
    );
    const rawToplevel = rawToplevelOut.trim();
    const toplevelReal = await realpath(path.resolve(targetDir, rawToplevel));
    const commonCandidate = path.resolve(targetDir, rawCommonDir);
    const commonStat = await ignoreExpectedError(lstat(commonCandidate), EXPECTED_FS_CODES, null);
    if (!commonStat?.isDirectory() || path.basename(commonCandidate) !== '.git') {
      return { ok: false, notice: 'Git common-dir 指向异常，已回退到当前目录' };
    }
    const commonReal = await realpath(commonCandidate);
    const mainCandidate = path.dirname(commonCandidate);
    const mainReal = await ignoreExpectedError(realpath(mainCandidate), EXPECTED_FS_CODES, null);
    const mainGitReal = mainReal
      ? await ignoreExpectedError(realpath(path.join(mainReal, '.git')), EXPECTED_FS_CODES, null)
      : null;
    if (!mainReal || mainGitReal !== commonReal) {
      return { ok: false, notice: 'Git 主检出目录校验异常，已回退到当前目录' };
    }
    return {
      ok: true,
      mainReal,
      toplevelReal,
      isWorktree: mainReal !== toplevelReal,
    };
  } catch {
    return { ok: false, notice: '当前目录不是 Git 仓库，已回退到当前目录' };
  }
}

/**
 * @param {string} rawProject
 * @param {{ homeDir?: string, preferNearestCanvas?: boolean }} [options]
 */
export async function resolveProjectLocation(rawProject, { homeDir = os.homedir(), preferNearestCanvas = true } = {}) {
  const inputDir = await realpath(path.resolve(rawProject));
  if (preferNearestCanvas) {
    const nearestCanvasRoot = await findNearestCanvasProjectRoot(inputDir, { homeDir });
    if (nearestCanvasRoot) {
      const gitInfo = await resolveGitRoot(nearestCanvasRoot);
      if (gitInfo.ok) {
        if (nearestCanvasRoot !== gitInfo.toplevelReal) {
          return { root: nearestCanvasRoot, inputDir, isGit: true, isWorktree: false, notice: null };
        }
        return {
          root: gitInfo.mainReal,
          inputDir,
          isGit: true,
          isWorktree: gitInfo.isWorktree,
          notice: null,
        };
      }
      return { root: nearestCanvasRoot, inputDir, isGit: false, isWorktree: false, notice: null };
    }
  }
  const gitInfo = await resolveGitRoot(inputDir);
  if (!gitInfo.ok) {
    return { root: inputDir, inputDir, isGit: false, isWorktree: false, notice: gitInfo.notice };
  }
  if (inputDir !== gitInfo.toplevelReal && await hasCanvasManifest(inputDir)) {
    return { root: inputDir, inputDir, isGit: true, isWorktree: false, notice: null };
  }
  return {
    root: gitInfo.mainReal,
    inputDir,
    isGit: true,
    isWorktree: gitInfo.isWorktree,
    notice: null,
  };
}

/**
 * @param {string} baseDir
 * @param {string} rawRelative
 * @param {{ exactName?: string }} [options]
 * @returns {Promise<string>}
 */
export async function assertSafeRelativeSubpath(baseDir, rawRelative, { exactName } = {}) {
  if (typeof rawRelative !== 'string' || !rawRelative.trim()) {
    throw new Error('路径参数不能为空');
  }
  if (rawRelative.includes('\0') || rawRelative.includes('\\') || path.isAbsolute(rawRelative)) {
    throw new Error('拒绝绝对路径或非法路径字符：' + rawRelative);
  }
  const parts = rawRelative.split('/').filter(Boolean);
  if (parts.some(part => part === '..')) {
    throw new Error('路径参数禁止包含 .. 越界片段：' + rawRelative);
  }
  const cleanParts = parts.filter(part => part !== '.');
  if (exactName && cleanParts.join('/') !== exactName) {
    throw new Error(`路径必须为项目内的 ${exactName} 目录`);
  }
  const baseReal = await realpath(baseDir);
  let cursor = baseReal;
  for (const part of cleanParts) {
    cursor = path.join(cursor, part);
    const entry = await lstat(cursor).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (entry?.isSymbolicLink()) {
      throw new Error('禁止通过符号链接越界写入：' + part);
    }
    if (entry && !entry.isDirectory()) {
      throw new Error('目标路径必须是目录：' + part);
    }
  }
  const target = cleanParts.length ? path.join(baseReal, ...cleanParts) : baseReal;
  if (!within(baseReal, target)) {
    throw new Error('目标路径越出项目根目录');
  }
  return target;
}

/**
 * @param {string} baseDir
 * @param {string} targetPath
 * @param {{ expectDir?: boolean, expectFile?: boolean }} [options]
 * @returns {Promise<string>}
 */
export async function assertSafeExistingTarget(baseDir, targetPath, { expectDir = false, expectFile = false } = {}) {
  const baseReal = await realpath(baseDir);
  const rel = path.relative(baseReal, targetPath);
  if (!within(baseReal, targetPath) || rel.split(path.sep).includes('..')) {
    throw new Error('目标路径越出基目录：' + targetPath);
  }
  let cursor = baseReal;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part);
    const entry = await lstat(cursor).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!entry) continue;
    if (entry.isSymbolicLink()) {
      throw new Error('禁止符号链接越界：' + cursor);
    }
  }
  const finalEntry = await lstat(targetPath).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (finalEntry) {
    if (expectDir && !finalEntry.isDirectory()) throw new Error('路径必须是目录：' + targetPath);
    if (expectFile && !finalEntry.isFile()) throw new Error('路径必须是普通文件：' + targetPath);
    const resolved = await realpath(targetPath);
    if (!within(baseReal, resolved)) {
      throw new Error('真实路径越出基目录：' + targetPath);
    }
  }
  return targetPath;
}

/** @param {string} rawPath */
export async function resolvePathThroughExistingAncestor(rawPath) {
  let probe = path.resolve(rawPath);
  /** @type {string[]} */
  const missing = [];
  for (;;) {
    const entry = await lstat(probe).catch(error => (error.code === 'ENOENT' ? null : Promise.reject(error)));
    if (entry) {
      return { existingPath: probe, existingStat: entry, missing };
    }
    const parent = path.dirname(probe);
    if (parent === probe) {
      throw Object.assign(new Error('本机配置路径无效'), { status: 400 });
    }
    missing.unshift(path.basename(probe));
    probe = parent;
  }
}

/**
 * 校验本机 profile 目录绝不落入项目仓库（含祖先 realpath 解析、macOS /tmp 别名归一化、符号链接穿越防护）。
 * @param {string} projectDir
 * @param {string} rawProfileDir
 */
export async function resolveSafeLocalProfileDir(projectDir, rawProfileDir) {
  const projectReal = await realpath(projectDir);
  const descReal = await realpath(path.join(projectReal, 'canvas')).catch(() => path.join(projectReal, 'canvas'));
  const resolvedInput = path.resolve(rawProfileDir);

  // 1. 词法路径直接落入项目仓库或描述目录时立即拒绝。
  if (within(projectReal, resolvedInput) || within(path.resolve(projectDir), resolvedInput) || within(descReal, resolvedInput)) {
    throw Object.assign(new Error('安全边界拒绝：场景账号凭据严禁写入项目仓库目录'), { status: 403 });
  }

  // 2. 沿父目录向上找到最近已存在节点，取 realpath 拼接剩余段，同时核查整条已存在祖先链均不穿过项目仓库。
  const { existingPath, existingStat, missing } = await resolvePathThroughExistingAncestor(resolvedInput);
  let ancestorReal;
  try {
    ancestorReal = await realpath(existingPath);
  } catch {
    throw Object.assign(new Error('本机配置路径包含无效或悬空的符号链接'), { status: 400 });
  }
  const targetReal = missing.length ? path.join(ancestorReal, ...missing) : ancestorReal;
  if (
    within(projectReal, ancestorReal) ||
    within(projectReal, targetReal) ||
    within(descReal, ancestorReal) ||
    within(descReal, targetReal)
  ) {
    throw Object.assign(new Error('安全边界拒绝：场景账号凭据严禁写入项目仓库目录'), { status: 403 });
  }

  // 逐级检查已存在祖先是否途经项目仓库（防止 projectDir/link-out/sub 绕过）。
  let cur = existingPath;
  for (;;) {
    const curReal = await ignoreExpectedError(realpath(cur), EXPECTED_FS_CODES, null);
    if (curReal && (within(projectReal, curReal) || within(descReal, curReal))) {
      throw Object.assign(new Error('安全边界拒绝：场景账号凭据严禁写入项目仓库目录'), { status: 403 });
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  // 3. 禁止末端目录本身为符号链接；若祖先已存在则其真实目标必须是普通目录。
  if (missing.length === 0) {
    if (existingStat.isSymbolicLink()) {
      throw Object.assign(new Error('本机配置目录禁止符号链接'), { status: 400 });
    }
    if (!existingStat.isDirectory()) {
      throw Object.assign(new Error('本机配置目录必须是普通目录'), { status: 400 });
    }
  } else {
    const resolvedStat = await stat(ancestorReal);
    if (!resolvedStat.isDirectory()) {
      throw Object.assign(new Error('本机配置目录祖先路径必须是普通目录'), { status: 400 });
    }
  }

  return { projectReal, descReal, profileDir: targetReal, existed: missing.length === 0 };
}

/**
 * 校验项目目录下是否存在有效的 canvas/canvas.json 文件（普通文件且可解析为 JSON 对象）。
 * @param {string | undefined | null} projectDir
 * @returns {Promise<boolean>}
 */
export async function hasValidCanvasProject(projectDir) {
  if (!projectDir || typeof projectDir !== 'string' || !projectDir.trim()) return false;
  const canvasFile = path.join(projectDir, 'canvas', 'canvas.json');
  try {
    const info = await stat(canvasFile);
    if (!info.isFile()) return false;
    const parsed = JSON.parse(await readFile(canvasFile, 'utf8'));
    return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed));
  } catch {
    return false;
  }
}

/**
 * @param {string} projectDir
 * @param {Array<{ slug?: string | null, projectDir?: string }>} existingEntries
 * @param {{ explicitSlug?: string, profileSlug?: string | null, matchedSlug?: string | null }} [options]
 */
export function allocateSlugInList(projectDir, existingEntries, { explicitSlug, profileSlug, matchedSlug } = {}) {
  const taken = new Set(existingEntries.map(item => item.slug).filter(Boolean));
  if (explicitSlug !== undefined) {
    const valid = deriveBaseSlug(projectDir, explicitSlug);
    if (taken.has(valid)) {
      const owner = existingEntries.find(item => item.slug === valid);
      /** @type {Error & { code?: string }} */
      const err = new Error(`项目短名「${valid}」已被其他项目（${owner?.projectDir ?? '未知路径'}）占用，请换一个 slug`);
      err.code = 'SLUG_CONFLICT';
      throw err;
    }
    return valid;
  }
  if (matchedSlug && isValidSlug(matchedSlug) && !taken.has(matchedSlug)) return matchedSlug;
  if (profileSlug && isValidSlug(profileSlug) && !taken.has(profileSlug)) return profileSlug;
  const base = deriveBaseSlug(projectDir);
  if (!taken.has(base)) return base;

  const parentRaw = path.basename(path.dirname(path.resolve(projectDir)));
  const parentNorm = normalizeSlugSegment(parentRaw);
  if (parentNorm) {
    let withParent = truncateSlug(`${parentNorm}-${base}`, SLUG_MAX_LENGTH);
    if (withParent.startsWith('xn-')) withParent = truncateSlug('p-' + withParent, SLUG_MAX_LENGTH);
    if (RESERVED_SLUGS.has(withParent)) withParent = truncateSlug(withParent, SLUG_MAX_LENGTH - 4) + '-app';
    if (isValidSlug(withParent) && !taken.has(withParent)) return withParent;
  }

  for (let n = 2; n < 1000; n++) {
    const suffix = `-${n}`;
    const candidate = truncateSlug(base, SLUG_MAX_LENGTH - suffix.length) + suffix;
    if (isValidSlug(candidate) && !taken.has(candidate)) return candidate;
  }
  throw new Error('无法为项目分配不冲突的短名：' + projectDir);
}
