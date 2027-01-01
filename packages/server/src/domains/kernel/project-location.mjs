// @ts-check
import { lstat, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { ignoreExpectedError } from '@miyoo/schema/errors';
import { within } from '@miyoo/schema/host';

export {
  allocateSlugInList,
  DEFAULT_SERVER_PORT,
  deriveBaseSlug,
  findNearestCanvasProjectRoot,
  hasValidCanvasProject,
  isBroadSystemOrHomeDir,
  isManagedProfileDir,
  isValidSlug,
  legacyLockFilePath,
  legacyProbeLockFilePath,
  lockFilePath,
  miyooHome,
  normalizeSlugSegment,
  profileDirFor,
  projectIdFor,
  recentProjectsFilePath,
  RESERVED_SLUGS,
  resolveProjectLocation,
  runtimeDir,
  SLUG_MAX_LENGTH,
  SLUG_MIN_LENGTH,
  SLUG_PATTERN,
  truncateSlug,
  within,
} from '@miyoo/schema/host';

const EXPECTED_FS_CODES = ['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP'];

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
    if (entry?.isSymbolicLink()) throw new Error('禁止通过符号链接越界写入：' + part);
    if (entry && !entry.isDirectory()) throw new Error('目标路径必须是目录：' + part);
  }
  const target = cleanParts.length ? path.join(baseReal, ...cleanParts) : baseReal;
  if (!within(baseReal, target)) throw new Error('目标路径越出项目根目录');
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
    if (entry.isSymbolicLink()) throw new Error('禁止符号链接越界：' + cursor);
  }
  const finalEntry = await lstat(targetPath).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (finalEntry) {
    if (expectDir && !finalEntry.isDirectory()) throw new Error('路径必须是目录：' + targetPath);
    if (expectFile && !finalEntry.isFile()) throw new Error('路径必须是普通文件：' + targetPath);
    const resolved = await realpath(targetPath);
    if (!within(baseReal, resolved)) throw new Error('真实路径越出基目录：' + targetPath);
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
    if (entry) return { existingPath: probe, existingStat: entry, missing };
    const parent = path.dirname(probe);
    if (parent === probe) throw Object.assign(new Error('本机配置路径无效'), { status: 400 });
    missing.unshift(path.basename(probe));
    probe = parent;
  }
}

/**
 * 校验本机 profile 目录绝不落入项目仓库。
 * @param {string} projectDir
 * @param {string} rawProfileDir
 */
export async function resolveSafeLocalProfileDir(projectDir, rawProfileDir) {
  const projectReal = await realpath(projectDir);
  const descReal = await realpath(path.join(projectReal, 'canvas')).catch(() => path.join(projectReal, 'canvas'));
  const resolvedInput = path.resolve(rawProfileDir);
  if (within(projectReal, resolvedInput) || within(path.resolve(projectDir), resolvedInput) || within(descReal, resolvedInput)) {
    throw Object.assign(new Error('安全边界拒绝：场景账号凭据严禁写入项目仓库目录'), { status: 403 });
  }
  const { existingPath, existingStat, missing } = await resolvePathThroughExistingAncestor(resolvedInput);
  let ancestorReal;
  try {
    ancestorReal = await realpath(existingPath);
  } catch {
    throw Object.assign(new Error('本机配置路径包含无效或悬空的符号链接'), { status: 400 });
  }
  const targetReal = missing.length ? path.join(ancestorReal, ...missing) : ancestorReal;
  if (
    within(projectReal, ancestorReal) || within(projectReal, targetReal) ||
    within(descReal, ancestorReal) || within(descReal, targetReal)
  ) {
    throw Object.assign(new Error('安全边界拒绝：场景账号凭据严禁写入项目仓库目录'), { status: 403 });
  }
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
  if (missing.length === 0) {
    if (existingStat.isSymbolicLink()) throw Object.assign(new Error('本机配置目录禁止符号链接'), { status: 400 });
    if (!existingStat.isDirectory()) throw Object.assign(new Error('本机配置目录必须是普通目录'), { status: 400 });
  } else {
    const resolvedStat = await stat(ancestorReal);
    if (!resolvedStat.isDirectory()) throw Object.assign(new Error('本机配置目录祖先路径必须是普通目录'), { status: 400 });
  }
  return { projectReal, descReal, profileDir: targetReal, existed: missing.length === 0 };
}
