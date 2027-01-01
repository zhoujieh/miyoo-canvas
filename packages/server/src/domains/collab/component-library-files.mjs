// @ts-check
import { constants } from 'node:fs';
import { access, lstat, open, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { normalizeComponentLibrary, sanitizeRelativePath } from '@miyoo/schema/component-library';
import { matchesImageSignature } from '../storage/assets.mjs';
import { isBroadSystemOrHomeDir, within } from '../kernel/project-location.mjs';

export const COMPONENT_LIBRARY_MAX_DOC_BYTES = 256 * 1024;
export const COMPONENT_LIBRARY_MAX_ASSET_BYTES = 10 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;

const PROJECT_MARKERS = Object.freeze([
  '.git',
  'package.json',
  'settings.gradle',
  'settings.gradle.kts',
  'oh-package.json5',
  'pubspec.yaml',
  'Cargo.toml',
  'go.mod',
  'pyproject.toml',
]);
const DOC_EXTS = new Set(['.md', '.mdx', '.txt']);
const ASSET_MIME_BY_EXT = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.avif', 'image/avif'],
  ['.svg', 'image/svg+xml'],
]);
const FORBIDDEN_MOUNT_SUBTREES = ['/etc', '/private/etc', '/root', '/System', '/Library', '/Applications', '/usr', '/bin', '/sbin'];
const AVIF_BRANDS = new Set(['avif', 'avis', 'mif1', 'msf1']);

/** @param {string} candidate @param {string} base */
const isSameOrInside = (candidate, base) => candidate === base || within(base, candidate);

/**
 * 校验本机挂载 `repoPath`：真实目录、非系统/敏感/家目录，且含至少一项工程特征文件。
 * @param {unknown} rawRepoPath
 * @returns {Promise<{ ok: true, repoPath: string } | { ok: false, message: string }>}
 */
export async function validateRepoPath(rawRepoPath) {
  if (typeof rawRepoPath !== 'string' || !rawRepoPath.trim()) {
    return { ok: false, message: 'repoPath 不能为空' };
  }
  const trimmed = rawRepoPath.trim();
  if (trimmed.includes('\0') || !path.isAbsolute(trimmed)) {
    return { ok: false, message: 'repoPath 必须是本机绝对目录路径' };
  }
  const resolved = path.resolve(trimmed);
  const homeDir = path.resolve(os.homedir());
  const sshDir = path.join(homeDir, '.ssh');
  const isBlocked = async (/** @type {string} */ p) => (
    p === path.parse(p).root
    || await isBroadSystemOrHomeDir(p, homeDir)
    || isSameOrInside(p, sshDir)
    || FORBIDDEN_MOUNT_SUBTREES.some(sub => isSameOrInside(p, sub))
  );
  if (await isBlocked(resolved)) {
    return { ok: false, message: '禁止将根目录、系统受保护目录、~/.ssh 或用户主目录挂载为组件库仓库' };
  }
  let real;
  try {
    real = await realpath(resolved);
    if (!(await stat(real)).isDirectory()) return { ok: false, message: 'repoPath 必须指向存在的目录' };
  } catch {
    return { ok: false, message: 'repoPath 目录不存在或无权访问' };
  }
  if (await isBlocked(real)) {
    return { ok: false, message: '禁止将根目录、系统受保护目录、~/.ssh 或用户主目录挂载为组件库仓库' };
  }
  for (const marker of PROJECT_MARKERS) {
    try {
      await access(path.join(real, marker));
      return { ok: true, repoPath: real };
    } catch { /* 继续检测下一个工程特征 */ }
  }
  return { ok: false, message: 'repoPath 目录缺少工程特征文件（如 .git / package.json / settings.gradle）' };
}

/**
 * 以 `O_RDONLY | O_NOFOLLOW` + `realpath` + `inode` 比对安全打开组件仓内文件，严防软链逃逸。
 * @param {string} repoPath
 * @param {unknown} rawRelPath
 */
async function openRepoFileNoFollow(repoPath, rawRelPath) {
  const rel = sanitizeRelativePath(rawRelPath, 512);
  if (!rel) return { ok: false, code: 'INVALID_PATH', message: '文件路径无效' };
  const repoReal = await realpath(repoPath);
  let current = repoReal;
  for (const part of rel.split('/')) {
    current = path.join(current, part);
    try {
      if ((await lstat(current)).isSymbolicLink()) {
        return { ok: false, code: 'SYMLINK_FORBIDDEN', message: '禁止读取软链文件' };
      }
    } catch (error) {
      const code = /** @type {NodeJS.ErrnoException} */ (error)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return { ok: false, code: 'NOT_FOUND', message: '文件不存在' };
      throw error;
    }
  }
  if (!within(repoReal, current) || await realpath(current) !== current) {
    return { ok: false, code: 'PATH_ESCAPE', message: '文件路径超出组件库根目录' };
  }
  let handle;
  try {
    handle = await open(current, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error)?.code;
    if (code === 'ELOOP' || code === 'ENOENT' || code === 'ENOTDIR') {
      return { ok: false, code: code === 'ELOOP' ? 'SYMLINK_FORBIDDEN' : 'NOT_FOUND', message: code === 'ELOOP' ? '禁止读取软链文件' : '文件不存在' };
    }
    throw error;
  }
  try {
    const opened = await handle.stat();
    const named = await lstat(current);
    if (!opened.isFile() || named.dev !== opened.dev || named.ino !== opened.ino || await realpath(current) !== current) {
      await handle.close();
      return { ok: false, code: 'PATH_ESCAPE', message: '文件校验失败' };
    }
    return { ok: true, handle, stat: opened, relativePath: rel };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** @param {import('node:fs/promises').FileHandle} handle @param {number} maxBytes */
async function readHandleBounded(handle, maxBytes) {
  const buf = Buffer.allocUnsafe(maxBytes + 1);
  let offset = 0;
  while (offset < buf.length) {
    const { bytesRead } = await handle.read(buf, offset, buf.length - offset, null);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  const truncated = offset > maxBytes;
  return { buffer: buf.subarray(0, truncated ? maxBytes : offset), truncated };
}

/** @param {Buffer} buffer */
function decodeUtf8Safe(buffer) {
  let end = buffer.length;
  if (end > 0) {
    let i = end - 1;
    while (i >= 0 && i >= end - 4 && (buffer[i] & 0xc0) === 0x80) i -= 1;
    if (i >= 0) {
      const lead = buffer[i];
      const expected = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
      if (end - i < expected) end = i;
    }
  }
  return buffer.subarray(0, end).toString('utf8');
}

/**
 * 安全读取组件仓内文档文件（仅 `.md` / `.mdx` / `.txt`，上限 256 KiB）。
 * @param {string} repoPath
 * @param {unknown} docFile
 */
export async function readComponentDocFile(repoPath, docFile) {
  const rel = sanitizeRelativePath(docFile, 512);
  if (!rel || !DOC_EXTS.has(path.extname(rel).toLowerCase())) {
    return { ok: false, code: 'INVALID_DOC_EXT', message: '仅支持读取 .md / .mdx / .txt 文档' };
  }
  const opened = await openRepoFileNoFollow(repoPath, rel);
  if (!opened.ok) return opened;
  const { handle, stat: fileStat, relativePath } = /** @type {any} */ (opened);
  try {
    const { buffer, truncated } = await readHandleBounded(handle, COMPONENT_LIBRARY_MAX_DOC_BYTES);
    return { ok: true, content: truncated ? decodeUtf8Safe(buffer) : buffer.toString('utf8'), mtimeMs: fileStat.mtimeMs, relativePath, truncated };
  } finally {
    await handle.close();
  }
}

/** @param {Buffer} bytes @param {string} mime */
function matchesComponentAssetSignature(bytes, mime) {
  if (mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/gif' || mime === 'image/webp') {
    return matchesImageSignature(bytes, mime);
  }
  if (mime === 'image/avif') {
    return bytes.length >= 12 && bytes.subarray(4, 8).toString('ascii') === 'ftyp' && AVIF_BRANDS.has(bytes.subarray(8, 12).toString('ascii'));
  }
  if (mime === 'image/svg+xml') {
    if (!bytes.length || bytes.includes(0)) return false;
    const head = bytes.subarray(0, Math.min(bytes.length, 4096)).toString('utf8').trimStart().toLowerCase();
    return head.startsWith('<svg') || ((head.startsWith('<?xml') || head.startsWith('<!--')) && head.includes('<svg'));
  }
  return false;
}

/**
 * 安全读取组件仓内图片文件（仅限白名单扩展名 + 魔数校验，上限 10 MiB）。
 * @param {string} repoPath
 * @param {unknown} assetRelPath
 */
export async function readComponentAssetFile(repoPath, assetRelPath) {
  const rel = sanitizeRelativePath(assetRelPath, 512);
  const mime = rel ? ASSET_MIME_BY_EXT.get(path.extname(rel).toLowerCase()) : null;
  if (!rel || !mime) {
    return { ok: false, code: 'INVALID_ASSET_EXT', message: '仅支持读取 png/jpg/jpeg/webp/gif/avif/svg 图片' };
  }
  const opened = await openRepoFileNoFollow(repoPath, rel);
  if (!opened.ok) return opened;
  const { handle, stat: fileStat, relativePath } = /** @type {any} */ (opened);
  try {
    if (fileStat.size > COMPONENT_LIBRARY_MAX_ASSET_BYTES) {
      return { ok: false, code: 'TOO_LARGE', message: '图片文件超过 10 MiB 上限' };
    }
    const { buffer, truncated } = await readHandleBounded(handle, COMPONENT_LIBRARY_MAX_ASSET_BYTES);
    if (truncated) return { ok: false, code: 'TOO_LARGE', message: '图片文件超过 10 MiB 上限' };
    if (!matchesComponentAssetSignature(buffer, mime)) {
      return { ok: false, code: 'INVALID_SIGNATURE', message: '图片文件内容与扩展名不匹配' };
    }
    return { ok: true, buffer, mime, mtimeMs: fileStat.mtimeMs, relativePath };
  } finally {
    await handle.close();
  }
}

/**
 * 只读读取 L1 仓内原生清单（兼容通用 `{ components }` 与 Kuikly `manifest.json` 风格）。
 * @param {string} repoPath
 * @param {string | undefined} manifestPath
 */
export async function readUpstreamManifest(repoPath, manifestPath) {
  if (!repoPath || !manifestPath) return null;
  const opened = await openRepoFileNoFollow(repoPath, manifestPath);
  if (!opened.ok) return null;
  const { handle } = /** @type {any} */ (opened);
  let raw;
  try {
    const { buffer, truncated } = await readHandleBounded(handle, MAX_MANIFEST_BYTES);
    if (truncated) return null;
    raw = JSON.parse(buffer.toString('utf8'));
  } catch {
    return null;
  } finally {
    await handle.close();
  }
  const rawList = Array.isArray(raw) ? raw : (Array.isArray(raw?.components) ? raw.components : (Array.isArray(raw?.items) ? raw.items : []));
  const components = rawList.map((/** @type {any} */ item, /** @type {number} */ idx) => {
    if (!item || typeof item !== 'object') return null;
    const id = item.id || item.name || item.component || `comp-${idx + 1}`;
    const name = item.name || item.component || item.id || '';
    if (!name) return null;
    return {
      id, name,
      ...(item.zhName || item.title || item.label ? { zhName: item.zhName || item.title || item.label } : {}),
      category: item.category || item.group || 'general',
      summary: item.summary || item.description || item.desc || name,
      whenToUse: Array.isArray(item.whenToUse) ? item.whenToUse : [],
      whenNotToUse: Array.isArray(item.whenNotToUse) ? item.whenNotToUse : [],
      ...(item.sourceFile || item.path || item.entry ? { sourceFile: item.sourceFile || item.path || item.entry } : {}),
      ...(item.docFile || item.doc || item.readme ? { docFile: item.docFile || item.doc || item.readme } : {}),
      ...(item.previewUrl || item.demoUrl ? { previewUrl: item.previewUrl || item.demoUrl } : {}),
      ...(Array.isArray(item.props) ? { props: item.props } : {}),
    };
  }).filter(Boolean);
  return normalizeComponentLibrary({
    source: {
      name: raw?.source?.name || raw?.name || '',
      version: raw?.source?.version || raw?.version || '',
      standard: raw?.source?.standard || raw?.standard || '',
      manifestPath,
    },
    categories: Array.isArray(raw?.categories) ? raw.categories : [],
    components,
  }, { strict: false });
}
