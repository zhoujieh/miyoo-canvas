// @ts-check
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, copyFile, link, lstat, mkdir, readdir, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isValidProjectUuid } from '@miyoo/schema';
import { ignoreExpectedError } from '@miyoo/schema/errors';
import { within } from './project-location.mjs';

const EXPECTED_FS_CODES = ['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP'];
const HEX_SCOPE_RE = /^[a-f0-9]{64}$/;

/**
 * 幂等、安全地将旧哈希作用域目录中的历史评审媒体迁移（优先硬链，跨盘复制并保留权限）至新的 `projectUuid` 主作用域目录。
 * 绝不覆盖目标同名文件，绝不跟随符号链接越界，且跳过非普通文件。
 * 独立于 project.mjs 存放，避免 changes-ownership / MCP 运行时产物误引入 proxy-html-inject 与 bridge.js。
 * @param {string} descDir
 * @param {{ projectUuid?: string | null, profileDir?: string | null, homeDir?: string | null }} [options]
 * @returns {Promise<{ migrated: number, skipped: number, primaryScope: string | null }>}
 */
export async function migrateLegacyReviewMedia(descDir, { projectUuid = null, profileDir = null, homeDir = null } = {}) {
  if (!isValidProjectUuid(projectUuid)) return { migrated: 0, skipped: 0, primaryScope: null };
  const normalizedUuid = projectUuid.trim().toLowerCase();
  const primaryScope = createHash('sha256').update(JSON.stringify(['projectUuid', normalizedUuid])).digest('hex');
  const runtimeDir = path.resolve(homeDir || process.env.MIYOO_HOME || path.join(os.homedir(), '.miyoo'), 'review-media');
  const runtimeStat = await ignoreExpectedError(() => lstat(runtimeDir), EXPECTED_FS_CODES, null);
  if (!runtimeStat || runtimeStat.isSymbolicLink() || !runtimeStat.isDirectory()) {
    return { migrated: 0, skipped: 0, primaryScope };
  }
  const runtimeReal = await ignoreExpectedError(() => realpath(runtimeDir), EXPECTED_FS_CODES, null);
  if (!runtimeReal) return { migrated: 0, skipped: 0, primaryScope };
  const primaryDir = path.join(runtimeReal, primaryScope);
  if (!within(runtimeReal, primaryDir)) return { migrated: 0, skipped: 0, primaryScope };
  const primaryStat = await ignoreExpectedError(() => lstat(primaryDir), EXPECTED_FS_CODES, null);
  if (primaryStat && (primaryStat.isSymbolicLink() || !primaryStat.isDirectory())) {
    return { migrated: 0, skipped: 0, primaryScope };
  }
  const descReal = await ignoreExpectedError(() => realpath(descDir), EXPECTED_FS_CODES, null);
  if (!descReal) return { migrated: 0, skipped: 0, primaryScope };

  /** @type {Set<string>} */
  const fallbackScopes = new Set();
  fallbackScopes.add(createHash('sha256').update(JSON.stringify([descReal])).digest('hex'));
  if (profileDir) {
    const profileReal = await ignoreExpectedError(() => realpath(profileDir), EXPECTED_FS_CODES, null);
    if (profileReal) {
      fallbackScopes.add(createHash('sha256').update(JSON.stringify([descReal, profileReal])).digest('hex'));
    }
  }
  fallbackScopes.add(createHash('sha256').update(JSON.stringify([descReal, undefined])).digest('hex'));
  fallbackScopes.delete(primaryScope);

  let migrated = 0;
  let skipped = 0;
  let primaryEnsured = Boolean(primaryStat);
  for (const scope of fallbackScopes) {
    if (!HEX_SCOPE_RE.test(scope)) continue;
    const srcDir = path.join(runtimeReal, scope);
    if (!within(runtimeReal, srcDir)) continue;
    const srcDirStat = await ignoreExpectedError(() => lstat(srcDir), EXPECTED_FS_CODES, null);
    if (!srcDirStat || srcDirStat.isSymbolicLink() || !srcDirStat.isDirectory()) continue;
    const srcDirReal = await ignoreExpectedError(() => realpath(srcDir), EXPECTED_FS_CODES, null);
    if (!srcDirReal || srcDirReal !== srcDir || !within(runtimeReal, srcDirReal)) continue;
    const entries = await ignoreExpectedError(() => readdir(srcDirReal, { withFileTypes: true }), EXPECTED_FS_CODES, []);
    for (const entry of entries) {
      const name = entry.name;
      if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || name.includes('\0')) continue;
      if (!entry.isFile() || entry.isSymbolicLink()) continue;
      const srcPath = path.join(srcDirReal, name);
      const targetPath = path.join(primaryDir, name);
      if (!within(srcDirReal, srcPath) || !within(primaryDir, targetPath)) continue;
      const srcFileStat = await ignoreExpectedError(() => lstat(srcPath), EXPECTED_FS_CODES, null);
      if (!srcFileStat || srcFileStat.isSymbolicLink() || !srcFileStat.isFile()) continue;
      const existingTarget = await ignoreExpectedError(() => lstat(targetPath), EXPECTED_FS_CODES, null);
      if (existingTarget) {
        skipped += 1;
        continue;
      }
      if (!primaryEnsured) {
        await mkdir(primaryDir, { recursive: true, mode: 0o700 });
        primaryEnsured = true;
      }
      try {
        await link(srcPath, targetPath);
        migrated += 1;
      } catch (err) {
        const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
        if (code === 'EEXIST') {
          skipped += 1;
          continue;
        }
        try {
          await copyFile(srcPath, targetPath, constants.COPYFILE_EXCL);
          await chmod(targetPath, srcFileStat.mode & 0o777);
          migrated += 1;
        } catch (copyErr) {
          if (/** @type {NodeJS.ErrnoException} */ (copyErr)?.code === 'EEXIST') skipped += 1;
          else throw copyErr;
        }
      }
    }
  }
  return { migrated, skipped, primaryScope };
}
