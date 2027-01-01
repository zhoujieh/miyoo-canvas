// @ts-check
import path from 'node:path';
import { realpath } from 'node:fs/promises';
import { ignoreExpectedError } from '../errors.mjs';
import { projectIdFor } from './location.mjs';

export const PROJECT_STAGES = Object.freeze(['todo', 'in-progress', 'in-review', 'done']);
export const DEFAULT_PROJECT_STAGE = 'in-progress';
const PROJECT_STAGE_SET = new Set(PROJECT_STAGES);
const FS_MISSING_CODES = ['ENOENT', 'ENOTDIR'];

/** @param {unknown} stage */
export function isValidProjectStage(stage) {
  return typeof stage === 'string' && PROJECT_STAGE_SET.has(stage);
}

/** @param {unknown} stage */
export function normalizeProjectStage(stage) {
  return isValidProjectStage(stage) ? /** @type {string} */ (stage) : DEFAULT_PROJECT_STAGE;
}

/** @param {unknown} value */
export function normalizeStageOrder(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * @typedef {Record<string, unknown> & {
 *   slug?: string | null,
 *   projectId?: string,
 *   projectDir: string,
 *   profileDir?: string | null,
 *   title?: string | null,
 *   iteration?: string | null,
 *   lastUsedAt?: string | null,
 *   stage?: string,
 *   stageOrder?: number | null,
 *   isBuiltin?: boolean,
 * }} RecentProjectRecord
 */

/**
 * Compute updated stage & intra-column ordering for a projects registry list.
 * @param {RecentProjectRecord[]} sourceProjects
 * @param {{
 *   slug: string,
 *   stage: string,
 *   orderedSlugs?: string[],
 *   fallbackEntry?: Partial<RecentProjectRecord> | null,
 *   maxProjects: number,
 *   isBuiltinProject: (dir: string) => Promise<boolean>,
 *   samePath: (a: string, b: string) => Promise<boolean>,
 * }} options
 */
export async function applyProjectStageUpdate(sourceProjects, {
  slug,
  stage,
  orderedSlugs,
  fallbackEntry,
  maxProjects,
  isBuiltinProject,
  samePath,
}) {
  const projects = sourceProjects.map(item => ({ ...item }));
  let target = projects.find(item => item.slug === slug) ?? null;

  if (!target && fallbackEntry?.projectDir) {
    for (const item of projects) {
      if (!item.slug && await samePath(item.projectDir, fallbackEntry.projectDir)) {
        item.slug = slug;
        target = item;
        break;
      }
    }
  }

  if (!target && fallbackEntry?.projectDir && !fallbackEntry.isBuiltin) {
    const resolvedDir = await ignoreExpectedError(
      () => realpath(fallbackEntry.projectDir ?? ''),
      FS_MISSING_CODES,
      path.resolve(fallbackEntry.projectDir),
    );
    if (!(await isBuiltinProject(resolvedDir))) {
      target = {
        slug,
        projectId: typeof fallbackEntry.projectId === 'string' && fallbackEntry.projectId.trim()
          ? fallbackEntry.projectId.trim()
          : projectIdFor(resolvedDir),
        projectDir: resolvedDir,
        profileDir: typeof fallbackEntry.profileDir === 'string' && fallbackEntry.profileDir.trim()
          ? fallbackEntry.profileDir
          : null,
        title: typeof fallbackEntry.title === 'string' && fallbackEntry.title.trim()
          ? fallbackEntry.title.trim()
          : path.basename(resolvedDir),
        iteration: typeof fallbackEntry.iteration === 'string' && fallbackEntry.iteration.trim()
          ? fallbackEntry.iteration.trim()
          : null,
        lastUsedAt: typeof fallbackEntry.lastUsedAt === 'string' && fallbackEntry.lastUsedAt.trim()
          ? fallbackEntry.lastUsedAt
          : new Date().toISOString(),
        stage,
        stageOrder: null,
      };
      projects.push(target);
    }
  }

  if (!target) return null;
  target.stage = stage;

  if (Array.isArray(orderedSlugs)) {
    const seen = new Set();
    let nextOrder = 0;
    for (const itemSlug of orderedSlugs) {
      if (seen.has(itemSlug)) continue;
      seen.add(itemSlug);
      const member = projects.find(item => item.slug === itemSlug && item.stage === stage);
      if (member) member.stageOrder = nextOrder++;
    }
    const leftovers = projects
      .filter(item => item.stage === stage && !seen.has(item.slug))
      .sort((a, b) => (normalizeStageOrder(a.stageOrder) ?? Infinity) - (normalizeStageOrder(b.stageOrder) ?? Infinity));
    for (const member of leftovers) member.stageOrder = nextOrder++;
  } else {
    target.stageOrder = null;
  }

  return { updated: target, projects: projects.slice(0, maxProjects) };
}
