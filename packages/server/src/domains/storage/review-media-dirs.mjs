// @ts-check
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { reviewMediaFallbackScopes, reviewMediaPrimaryScope, within } from '../../project.mjs';

/**
 * 校验并解析单个评审媒体作用域目录，防止路径穿越回项目仓库或代码库目录。
 * @param {{
 *   root: string,
 *   scope: string,
 *   projectDir: string,
 *   repository: string,
 *   resolvedLocation: (p: string) => Promise<string>,
 *   MediaError: new (status: number, message: string) => Error,
 * }} opts
 */
async function safeScopeDirectory({ root, scope, projectDir, repository, resolvedLocation, MediaError }) {
  const dir = path.join(root, scope);
  if (within(projectDir, dir) || within(repository, dir) || await resolvedLocation(dir) !== dir) {
    throw new MediaError(403, '附件目录必须位于独立的本机运行时目录');
  }
  return dir;
}

/**
 * 创建评审媒体主目录与多级回退目录解析器（主目录优先 projectUuid，回退单路径与旧双路径哈希）。
 * @param {{
 *   projectDir: string,
 *   descDir: string,
 *   profileDir: string | null | undefined,
 *   runtime: string,
 *   repository: string,
 *   resolvedLocation: (p: string) => Promise<string>,
 *   openRegular: (file: string) => Promise<import('node:fs/promises').FileHandle | null | undefined>,
 *   MediaError: new (status: number, message: string) => Error,
 * }} opts
 */
export function createReviewMediaDirResolver({
  projectDir, descDir, profileDir, runtime, repository, resolvedLocation, openRegular, MediaError,
}) {
  async function directory() {
    if (await realpath(descDir) !== descDir) throw new MediaError(403, '描述目录必须位于项目内');
    const root = await resolvedLocation(runtime);
    return safeScopeDirectory({
      root, scope: await reviewMediaPrimaryScope(descDir), projectDir, repository, resolvedLocation, MediaError,
    });
  }

  async function candidateDirectories() {
    if (await realpath(descDir) !== descDir) throw new MediaError(403, '描述目录必须位于项目内');
    const root = await resolvedLocation(runtime);
    const primary = await safeScopeDirectory({
      root, scope: await reviewMediaPrimaryScope(descDir), projectDir, repository, resolvedLocation, MediaError,
    });
    const fallbackScopes = await reviewMediaFallbackScopes(descDir, profileDir);
    const dirs = [primary];
    for (const scope of fallbackScopes) {
      try {
        dirs.push(await safeScopeDirectory({ root, scope, projectDir, repository, resolvedLocation, MediaError }));
      } catch { /* 忽略无效回退目录 */ }
    }
    return dirs;
  }

  /** @param {string} fileName */
  async function openInCandidateDirectories(fileName) {
    for (const dir of await candidateDirectories()) {
      const filePath = path.join(dir, fileName);
      const handle = await openRegular(filePath);
      if (handle) return { handle, filePath };
    }
    return null;
  }

  return { directory, candidateDirectories, openInCandidateDirectories };
}
