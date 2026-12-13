import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

export function within(base, target) {
  const relative = path.relative(base, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

const execFileAsync = promisify(execFile);
const projectIdPattern = /^(?!xn-)[a-z0-9]+(?:-[a-z0-9]+)*$/;
const reservedIds = new Set(['canvas', 'www', 'api', 'miyoo']);

export const DEFAULT_SERVER_PORT = 47631;

export function miyooHome(overrideHome) {
  return path.resolve(overrideHome || process.env.MIYOO_HOME || path.join(os.homedir(), '.miyoo'));
}

export function runtimeDir(overrideHome) {
  return path.join(miyooHome(overrideHome), 'runtime');
}

export function lockFilePath(port = DEFAULT_SERVER_PORT, overrideHome) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('锁文件端口无效：' + port);
  }
  return path.join(runtimeDir(overrideHome), `server.${port}.lock`);
}

export function recentProjectsFilePath(overrideHome) {
  return path.join(miyooHome(overrideHome), 'recent-projects.json');
}

export function legacyLockFilePath(overrideHome) {
  return path.join(runtimeDir(overrideHome), 'server.lock');
}

export function legacyProbeLockFilePath(overrideHome) {
  return path.join(runtimeDir(overrideHome), 'detached.lock');
}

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

export function profileDirFor(projectId, overrideHome) {
  if (typeof projectId !== 'string' || !projectIdPattern.test(projectId) || reservedIds.has(projectId) || projectId.length > 30) {
    throw new Error('项目 ID 无效：' + projectId);
  }
  return path.join(miyooHome(overrideHome), 'projects', projectId);
}

async function hasCanvasManifest(dir) {
  try {
    const entry = await lstat(path.join(dir, 'canvas', 'canvas.json'));
    return entry.isFile();
  } catch {
    return false;
  }
}

export async function resolveProjectLocation(rawProject) {
  const inputDir = await realpath(path.resolve(rawProject));
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', inputDir, 'rev-parse', '--git-common-dir', '--is-bare-repository', '--is-inside-work-tree'],
      { timeout: 5000 },
    );
    const lines = stdout.trim().split(/\r?\n/);
    if (lines.length < 3) {
      return { root: inputDir, inputDir, isGit: false, isWorktree: false, notice: 'Git 信息不完整，已回退到当前目录' };
    }
    const [rawCommonDir, isBare, insideWorkTree] = lines;
    if (isBare === 'true' || insideWorkTree !== 'true') {
      return { root: inputDir, inputDir, isGit: false, isWorktree: false, notice: '检测到裸仓或非工作树目录，已回退到当前目录' };
    }
    const { stdout: rawToplevelOut } = await execFileAsync(
      'git',
      ['-C', inputDir, 'rev-parse', '--show-toplevel'],
      { timeout: 5000 },
    );
    const rawToplevel = rawToplevelOut.trim();
    const toplevelReal = await realpath(path.resolve(inputDir, rawToplevel));
    const commonCandidate = path.resolve(inputDir, rawCommonDir);
    const commonStat = await lstat(commonCandidate).catch(() => null);
    if (!commonStat?.isDirectory() || path.basename(commonCandidate) !== '.git') {
      return { root: inputDir, inputDir, isGit: false, isWorktree: false, notice: 'Git common-dir 指向异常，已回退到当前目录' };
    }
    const commonReal = await realpath(commonCandidate);
    const mainCandidate = path.dirname(commonCandidate);
    const mainReal = await realpath(mainCandidate).catch(() => null);
    const mainGitReal = mainReal ? await realpath(path.join(mainReal, '.git')).catch(() => null) : null;
    if (!mainReal || mainGitReal !== commonReal) {
      return { root: inputDir, inputDir, isGit: false, isWorktree: false, notice: 'Git 主检出目录校验异常，已回退到当前目录' };
    }
    if (inputDir !== toplevelReal && await hasCanvasManifest(inputDir)) {
      return { root: inputDir, inputDir, isGit: true, isWorktree: false, notice: null };
    }
    return {
      root: mainReal,
      inputDir,
      isGit: true,
      isWorktree: mainReal !== toplevelReal,
      notice: null,
    };
  } catch {
    return { root: inputDir, inputDir, isGit: false, isWorktree: false, notice: '当前目录不是 Git 仓库，已回退到当前目录' };
  }
}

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
