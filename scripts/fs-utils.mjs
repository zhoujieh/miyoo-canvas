import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * 跨平台需忽略的系统元数据文件名。
 */
export const IGNORED_SYSTEM_FILES = new Set(['.DS_Store', 'Thumbs.db']);

/**
 * 计算字符串或 Buffer 的 SHA-256 十六进制摘要。
 */
export function sha256(input) {
  return createHash('sha256').update(input).digest('hex');
}

/**
 * 计算指定文件内容的 SHA-256 十六进制摘要。
 */
export function sha256File(filePath) {
  return sha256(readFileSync(filePath));
}

/**
 * 统计 UTF-8 文本行数（结尾带换行时与 `wc -l` 一致，无换行非空末行也计入）。
 */
export function countLines(text) {
  if (!text) return 0;
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  return lines.length;
}

/**
 * 规范化可选目录字符串：非字符串或纯空白返回 `undefined`。
 */
export function normalizeOptionalDir(dir) {
  if (typeof dir !== 'string') return undefined;
  const trimmed = dir.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * 递归遍历目录下的普通文件，返回相对于 `dir` 的 POSIX 路径列表。
 */
export function walkFiles(dir, { prefix = '', skipNames = IGNORED_SYSTEM_FILES, skipDirs = null, skipRelPrefixes = null } = {}) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (skipNames && skipNames.has(entry.name)) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (skipDirs && skipDirs.has(entry.name)) continue;
      if (skipRelPrefixes && skipRelPrefixes.some(p => rel === p || rel.startsWith(`${p}/`))) continue;
      out.push(...walkFiles(path.join(dir, entry.name), { prefix: rel, skipNames, skipDirs, skipRelPrefixes }));
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}
