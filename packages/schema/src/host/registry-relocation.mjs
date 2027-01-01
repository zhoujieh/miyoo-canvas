// @ts-check
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { ignoreExpectedError } from '../errors.mjs';
import { isValidProjectUuid } from '../uuid.mjs';
import { hasValidCanvasProject, isManagedProfileDir, miyooHome, recentProjectsFilePath, within } from './location.mjs';

const FS_MISSING_CODES = ['ENOENT', 'ENOTDIR'];

/**
 * 校验候选 profileDir 是否为真实目录、非符号链接且严格位于 `<miyooHome>/projects/` 内。
 * @param {string | null | undefined} candidateDir
 * @param {string | undefined} miyooHomeDir
 * @returns {Promise<string | null>}
 */
export async function resolveValidatedManagedProfileDir(candidateDir, miyooHomeDir) {
  if (!candidateDir || typeof candidateDir !== 'string' || !candidateDir.trim() || !path.isAbsolute(candidateDir)) return null;
  const projectsRoot = path.resolve(miyooHome(miyooHomeDir), 'projects');
  const projectsRootReal = await ignoreExpectedError(() => realpath(projectsRoot), FS_MISSING_CODES, null);
  if (!projectsRootReal) return null;
  const resolved = path.resolve(candidateDir);
  if (!isManagedProfileDir(resolved, miyooHomeDir) && !within(projectsRootReal, resolved)) return null;
  if (resolved === projectsRoot || resolved === projectsRootReal) return null;
  const info = await ignoreExpectedError(() => lstat(resolved), FS_MISSING_CODES, null);
  if (!info || info.isSymbolicLink() || !info.isDirectory()) return null;
  const candidateReal = await ignoreExpectedError(() => realpath(resolved), FS_MISSING_CODES, null);
  if (!candidateReal || candidateReal === projectsRootReal || !within(projectsRootReal, candidateReal)) return null;
  return candidateReal;
}

/**
 * 按当前路径或 `canvas.json#projectUuid` 在 `recent-projects.json` 中查找既有项目条目。
 * 若目录已移动且原路径不再存在，则继承经校验位于 `<miyooHome>/projects/` 内的 `profileDir` 与原 `slug`。
 * @param {{
 *   projectDir?: string | null,
 *   projectUuid?: string | null,
 *   miyooHomeDir?: string,
 *   readRecentProjects: (opts?: { miyooHomeDir?: string }) => Promise<{ projects: Array<import('./project-stage.mjs').RecentProjectRecord> }>,
 *   readCanvasMeta: (dir: string | null | undefined) => Promise<{ projectUuid: string | null }>,
 *   samePath: (a: string | null | undefined, b: string | null | undefined) => Promise<boolean>,
 * }} opts
 */
export async function resolveRelocatedRecentProjectWithDeps({
  projectDir, projectUuid = null, miyooHomeDir, readRecentProjects, readCanvasMeta, samePath,
}) {
  if (!projectDir || typeof projectDir !== 'string' || !projectDir.trim()) return null;
  const resolvedProjectDir = await ignoreExpectedError(() => realpath(projectDir), FS_MISSING_CODES, path.resolve(projectDir));
  const existing = await readRecentProjects({ miyooHomeDir });
  for (const item of existing.projects) {
    if (await samePath(item.projectDir, resolvedProjectDir)) {
      const profileDir = await resolveValidatedManagedProfileDir(item.profileDir, miyooHomeDir);
      return { entry: item, profileDir, slug: item.slug ?? null, matchedBy: /** @type {const} */ ('path') };
    }
  }
  const normalizedUuid = isValidProjectUuid(projectUuid)
    ? projectUuid.trim().toLowerCase()
    : (await readCanvasMeta(resolvedProjectDir)).projectUuid;
  if (!normalizedUuid) return null;
  for (const item of existing.projects) {
    if (item.projectUuid !== normalizedUuid) continue;
    if (await hasValidCanvasProject(item.projectDir)) continue;
    const profileDir = await resolveValidatedManagedProfileDir(item.profileDir, miyooHomeDir);
    return { entry: item, profileDir, slug: item.slug ?? null, matchedBy: /** @type {const} */ ('projectUuid') };
  }
  return null;
}

/**
 * 仅在 `recent-projects.json` 已有匹配路径条目时原地补齐其 `projectUuid`，不凭空新建条目。
 * @param {{
 *   projectDir?: string | null,
 *   projectUuid?: string | null,
 *   miyooHomeDir?: string,
 *   version: number,
 *   enqueueRecentWrite: <T>(run: () => Promise<T>) => Promise<T>,
 *   withRegistryLock: <T>(home: string | undefined, fn: (ctx: { verifyLock: () => Promise<boolean> }) => Promise<T>) => Promise<T>,
 *   readRecentProjects: (opts?: { miyooHomeDir?: string }) => Promise<{ projects: Array<import('./project-stage.mjs').RecentProjectRecord> }>,
 *   writeAtomically: (file: string, payload: unknown, verifyLock: () => Promise<boolean>) => Promise<void>,
 *   samePath: (a: string | null | undefined, b: string | null | undefined) => Promise<boolean>,
 * }} opts
 */
export async function syncRecentProjectUuidWithDeps({
  projectDir, projectUuid, miyooHomeDir, version, enqueueRecentWrite, withRegistryLock, readRecentProjects, writeAtomically, samePath,
}) {
  if (!projectDir || typeof projectDir !== 'string' || !projectDir.trim() || !isValidProjectUuid(projectUuid)) return null;
  const file = recentProjectsFilePath(miyooHomeDir);
  const preInfo = await ignoreExpectedError(() => lstat(file), FS_MISSING_CODES, null);
  if (!preInfo || !preInfo.isFile() || preInfo.isSymbolicLink()) return null;
  const normalizedUuid = projectUuid.trim().toLowerCase();
  return enqueueRecentWrite(() => withRegistryLock(miyooHomeDir, async ({ verifyLock }) => {
    const resolvedProjectDir = await ignoreExpectedError(() => realpath(projectDir), FS_MISSING_CODES, path.resolve(projectDir));
    const existing = await readRecentProjects({ miyooHomeDir });
    let updated = null;
    const nextProjects = [];
    for (const item of existing.projects) {
      if (!updated && await samePath(item.projectDir, resolvedProjectDir)) {
        if (item.projectUuid === normalizedUuid) return item;
        updated = { ...item, projectUuid: normalizedUuid };
        nextProjects.push(updated);
      } else {
        nextProjects.push(item);
      }
    }
    if (!updated) return null;
    await writeAtomically(file, { version, projects: nextProjects }, verifyLock);
    return updated;
  }));
}
