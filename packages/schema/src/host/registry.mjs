// @ts-check
import { randomBytes } from 'node:crypto';
import { accessSync, constants } from 'node:fs';
import { link, lstat, mkdir, readFile, readlink, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { disposeQuietly, formatErrorMessage, ignoreExpectedError, isExpectedErrorCode } from '../errors.mjs';
import { isValidProjectUuid } from '../uuid.mjs';
import { allocateSlugInList, hasValidCanvasProject, isValidSlug, projectIdFor, recentProjectsFilePath } from './location.mjs';
import { resolveRelocatedRecentProjectWithDeps, resolveValidatedManagedProfileDir, syncRecentProjectUuidWithDeps } from './registry-relocation.mjs';
import { normalizeSlashes, pidAlive } from './process.mjs';
import { DEFAULT_PROJECT_STAGE, applyProjectStageUpdate, isValidProjectStage, normalizeProjectStage, normalizeStageOrder } from './project-stage.mjs';
import { redactHostText } from './redact.mjs';

const RECENT_PROJECTS_VERSION = 1;
const MAX_RECENT_PROJECTS = 20;
const REGISTRY_LOCK_TIMEOUT_MS = 6000;
const REGISTRY_LOCK_STALE_MS = 4000;
const FS_MISSING_CODES = ['ENOENT', 'ENOTDIR'];
/** @type {Promise<unknown>} */
let recentWriteQueue = Promise.resolve();

/** @param {string} label @param {unknown} error */
function logUnexpected(label, error) {
  console.error(`[miyoo-control-registry] ${label}: ${redactHostText(formatErrorMessage(error))}`);
}

/** @param {string} filePath @param {string} label */
async function unlinkQuietly(filePath, label) {
  await disposeQuietly(() => unlink(filePath), error => {
    if (!isExpectedErrorCode(error, ['ENOENT'])) logUnexpected(label, error);
  });
}

/** @param {string} filePath @param {string} label @returns {Promise<Record<string, unknown> | null>} */
async function readJsonFileOptional(filePath, label) {
  try {
    const raw = await ignoreExpectedError(() => readFile(filePath, 'utf8'), FS_MISSING_CODES, null);
    if (raw === null) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? /** @type {Record<string, unknown>} */ (parsed) : null;
  } catch (error) {
    if (error instanceof SyntaxError) {
      logUnexpected(`${label} JSON 损坏`, error);
      return null;
    }
    throw error;
  }
}

class LockLostError extends Error {
  constructor() {
    super('登记表锁已被其他进程接管');
    this.name = 'LockLostError';
  }
}

function resolveRepoExampleDirs() {
  const candidates = [
    fileURLToPath(new URL('../../../../assets/starter-project/', import.meta.url)),
    fileURLToPath(new URL('../../../assets/starter-project/', import.meta.url)),
    fileURLToPath(new URL('../../../server/test/fixtures/schema-v0/', import.meta.url)),
    fileURLToPath(new URL('../test/fixtures/schema-v0/', import.meta.url)),
  ];
  const existing = candidates.filter(dir => {
    try {
      accessSync(path.join(dir, 'canvas', 'canvas.json'), constants.R_OK);
      return true;
    } catch (error) {
      if (!isExpectedErrorCode(error, FS_MISSING_CODES)) logUnexpected('检查示例目录可读性失败', error);
      return false;
    }
  });
  return existing.length ? existing : candidates;
}

/** @param {string | null | undefined} a @param {string | null | undefined} b */
export async function samePath(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  try {
    return await realpath(a) === await realpath(b);
  } catch (error) {
    if (!isExpectedErrorCode(error, FS_MISSING_CODES)) logUnexpected('规范化路径失败，回退 resolve 比较', error);
    return path.resolve(a) === path.resolve(b);
  }
}

const PLUGIN_EXAMPLE_PATH_RE = /(?:^|\/)plugins\/zhoujieh\.miyoo-(?:ux-)?canvas\/[^/]+\/(?:examples|assets\/starter-project)(?:\/|$)/i;
const miyooPluginIds = new Set(['miyoo-canvas', 'miyoo-ux-canvas']);
const BUNDLED_EXAMPLE_SUBDIR = 'schema-v0';
const BUNDLED_STARTER_SUBDIR = 'starter-project';

/** @type {string | null | undefined} */
let cachedInstalledPluginRoot;
async function readInstalledPluginRoot() {
  if (cachedInstalledPluginRoot !== undefined) return cachedInstalledPluginRoot;
  for (const rel of ['./version.json', '../version.json']) {
    try {
      const parsed = await readJsonFileOptional(fileURLToPath(new URL(rel, import.meta.url)), '读取插件版本信息');
      if (typeof parsed?.pluginRoot === 'string' && parsed.pluginRoot.trim()) {
        cachedInstalledPluginRoot = parsed.pluginRoot.trim();
        return cachedInstalledPluginRoot;
      }
    } catch (error) {
      if (!isExpectedErrorCode(error, FS_MISSING_CODES)) logUnexpected('读取插件根目录失败', error);
    }
  }
  cachedInstalledPluginRoot = null;
  return null;
}

/** @param {string} targetPath */
async function hasBundledPluginExampleMarker(targetPath) {
  const resolvedTarget = path.resolve(targetPath);
  const baseName = path.basename(resolvedTarget);
  const parentDir = path.dirname(resolvedTarget);
  const parentName = path.basename(parentDir);

  if (baseName === BUNDLED_STARTER_SUBDIR && parentName === 'assets') {
    const pluginDir = path.dirname(parentDir);
    if (pluginDir === parentDir) return false;
    try {
      const parsed = await readJsonFileOptional(path.join(pluginDir, 'orca-plugin.json'), '读取插件清单');
      return typeof parsed?.id === 'string' && miyooPluginIds.has(parsed.id);
    } catch (error) {
      if (!isExpectedErrorCode(error, FS_MISSING_CODES)) logUnexpected('检查内置示例清单失败', error);
      return false;
    }
  }

  if (baseName !== BUNDLED_EXAMPLE_SUBDIR || parentName !== 'examples') return false;
  const pluginDir = path.dirname(parentDir);
  if (pluginDir === parentDir) return false;
  if (await ignoreExpectedError(() => lstat(path.join(pluginDir, '.git')), FS_MISSING_CODES, null)) return false;
  try {
    const parsed = await readJsonFileOptional(path.join(pluginDir, 'orca-plugin.json'), '读取插件清单');
    return typeof parsed?.id === 'string' && miyooPluginIds.has(parsed.id);
  } catch (error) {
    if (!isExpectedErrorCode(error, FS_MISSING_CODES)) logUnexpected('检查内置示例清单失败', error);
    return false;
  }
}

/** @param {unknown} dirPath */
export async function directoryExists(dirPath) {
  if (!dirPath || typeof dirPath !== 'string' || !dirPath.trim()) return false;
  try {
    const info = await stat(dirPath);
    return info.isDirectory();
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    return true;
  }
}

/** @param {unknown} projectDir @param {{ pluginRoot?: string }} [options] */
export async function isBuiltinExampleProject(projectDir, { pluginRoot } = {}) {
  if (!projectDir || typeof projectDir !== 'string' || !projectDir.trim()) return false;
  const rawResolved = path.resolve(projectDir);
  const realResolved = await ignoreExpectedError(() => realpath(projectDir), FS_MISSING_CODES, null);
  const linkResolved = realResolved
    ? null
    : await ignoreExpectedError(
      () => readlink(rawResolved).then(target => path.resolve(path.dirname(rawResolved), target)),
      ['ENOENT', 'EINVAL', 'ENOTDIR'],
      null,
    );
  const pathsToCheck = [rawResolved];
  for (const resolved of [realResolved, linkResolved]) {
    if (resolved && !pathsToCheck.includes(resolved)) pathsToCheck.push(resolved);
  }

  for (const p of pathsToCheck) {
    if (PLUGIN_EXAMPLE_PATH_RE.test(normalizeSlashes(p))) return true;
  }

  const candidates = [...resolveRepoExampleDirs()];
  const installedRoot = await readInstalledPluginRoot();
  for (const root of [pluginRoot, installedRoot]) {
    if (typeof root === 'string' && root.trim()) {
      const trimmedRoot = root.trim();
      candidates.push(
        path.join(trimmedRoot, 'assets', BUNDLED_STARTER_SUBDIR),
        path.join(trimmedRoot, 'examples', BUNDLED_EXAMPLE_SUBDIR),
        path.join(trimmedRoot, 'packages', 'server', 'test', 'fixtures', BUNDLED_EXAMPLE_SUBDIR),
      );
    }
  }
  for (const candidate of candidates) {
    if (await samePath(projectDir, candidate)) return true;
  }
  for (const p of pathsToCheck) {
    if (await hasBundledPluginExampleMarker(p)) return true;
  }
  return false;
}

/** @param {string | null | undefined} profileDir */
async function readProfileSlug(profileDir) {
  if (!profileDir) return null;
  try {
    const parsed = await readJsonFileOptional(path.join(profileDir, 'profile.json'), '读取项目 profile.json');
    return isValidSlug(parsed?.slug) ? parsed.slug : null;
  } catch (error) {
    if (!isExpectedErrorCode(error, FS_MISSING_CODES)) logUnexpected('读取项目短名失败', error);
    return null;
  }
}

/** @param {unknown} value */
const normalizeIteration = value => (typeof value === 'string' && value.trim() ? value.trim() : null);

/** @param {string | null | undefined} projectDir */
async function readCanvasMeta(projectDir) {
  if (!projectDir) return { title: null, iteration: null, projectUuid: null };
  try {
    const parsed = await readJsonFileOptional(path.join(projectDir, 'canvas', 'canvas.json'), '读取项目 canvas.json');
    return {
      title: typeof parsed?.title === 'string' && parsed.title.trim() ? parsed.title.trim() : null,
      iteration: normalizeIteration(parsed?.iteration),
      projectUuid: isValidProjectUuid(parsed?.projectUuid) ? parsed.projectUuid.trim().toLowerCase() : null,
    };
  } catch (error) {
    if (!isExpectedErrorCode(error, FS_MISSING_CODES)) logUnexpected('读取项目标题失败', error);
    return { title: null, iteration: null, projectUuid: null };
  }
}

/** @param {string} lockFile @param {{ pid: number, createdAt: number, token: string }} owner */
async function tryAcquireLockFile(lockFile, owner) {
  const candidate = `${lockFile}.${owner.token}.tmp`;
  await writeFile(candidate, JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
  try {
    await link(candidate, lockFile);
    return true;
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code !== 'EEXIST') throw error;
    return false;
  } finally {
    await unlinkQuietly(candidate, '清理临时锁文件失败');
  }
}

/** @param {string} lockFile */
async function readLockSnapshot(lockFile) {
  const info = await ignoreExpectedError(() => lstat(lockFile), FS_MISSING_CODES, null);
  if (!info) return null;
  const raw = await ignoreExpectedError(() => readFile(lockFile, 'utf8'), FS_MISSING_CODES, '');
  /** @type {Record<string, unknown> | null} */
  let parsed = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch (error) {
    if (!(error instanceof SyntaxError)) logUnexpected('解析登记表锁快照失败', error);
    parsed = null;
  }
  const staleByPid = Number.isSafeInteger(parsed?.pid) && !pidAlive(parsed?.pid);
  const createdAt = typeof parsed?.createdAt === 'number' ? parsed.createdAt : NaN;
  const staleByTime = Number.isFinite(createdAt)
    ? Date.now() - createdAt > REGISTRY_LOCK_STALE_MS
    : Date.now() - info.mtimeMs > 2000;
  const token = typeof parsed?.token === 'string' && parsed.token ? parsed.token : null;
  return {
    raw,
    token,
    stale: staleByPid || staleByTime,
    guardKey: token || `corrupt-${Math.floor(info.mtimeMs)}`,
  };
}

/** @param {string} lockFile */
async function reclaimStaleLock(lockFile) {
  const snap = await readLockSnapshot(lockFile);
  if (!snap || !snap.stale) return false;
  const guard = `${lockFile}.reap.${snap.guardKey}`;
  const reaper = { pid: process.pid, createdAt: Date.now(), token: randomBytes(12).toString('hex') };
  if (!(await tryAcquireLockFile(guard, reaper))) {
    const guardSnap = await readLockSnapshot(guard);
    if (guardSnap?.stale) await unlinkQuietly(guard, '清理过期回收守卫锁失败');
    return false;
  }
  try {
    const current = await readLockSnapshot(lockFile);
    if (!current || current.raw !== snap.raw || !current.stale) return false;
    await unlinkQuietly(lockFile, '清理过期登记表锁失败');
    return true;
  } finally {
    await unlinkQuietly(guard, '清理回收守卫锁失败');
  }
}

/**
 * @template T
 * @param {string | undefined} miyooHomeDir
 * @param {(ctx: { verifyLock: () => Promise<boolean> }) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withRegistryLock(miyooHomeDir, fn) {
  const file = recentProjectsFilePath(miyooHomeDir);
  const lockFile = file + '.lock';
  await mkdir(path.dirname(file), { recursive: true });
  const deadline = performance.now() + REGISTRY_LOCK_TIMEOUT_MS;

  while (true) {
    const token = randomBytes(12).toString('hex');
    let acquired = false;
    while (!acquired) {
      if (await tryAcquireLockFile(lockFile, { pid: process.pid, createdAt: Date.now(), token })) {
        acquired = true;
        break;
      }
      if (await reclaimStaleLock(lockFile)) continue;
      if (performance.now() >= deadline) throw new Error('等待项目登记表锁超时');
      await delay(15 + Math.floor(Math.random() * 15));
    }

    const verifyLock = async () => {
      const held = await readJsonFileOptional(lockFile, '校验登记表锁');
      return held?.token === token;
    };

    try {
      return await fn({ verifyLock });
    } catch (error) {
      if (error instanceof LockLostError && performance.now() < deadline) {
        await delay(10 + Math.floor(Math.random() * 15));
        continue;
      }
      throw error;
    } finally {
      if (await verifyLock()) await unlinkQuietly(lockFile, '释放登记表锁失败');
    }
  }
}

/** @param {{ miyooHomeDir?: string }} [options] */
export async function readRecentProjects({ miyooHomeDir } = {}) {
  const file = recentProjectsFilePath(miyooHomeDir);
  try {
    const info = await ignoreExpectedError(() => lstat(file), FS_MISSING_CODES, null);
    if (!info || !info.isFile() || info.isSymbolicLink()) {
      return { version: RECENT_PROJECTS_VERSION, projects: [] };
    }
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.projects)) {
      return { version: RECENT_PROJECTS_VERSION, projects: [] };
    }
    const projects = [];
    for (const item of parsed.projects) {
      if (!item || typeof item.projectDir !== 'string' || !item.projectDir.trim()) continue;
      const projectDir = item.projectDir;
      let duplicate = false;
      for (const existing of projects) {
        if (await samePath(existing.projectDir, projectDir)) {
          duplicate = true;
          break;
        }
      }
      if (duplicate) continue;
      projects.push({
        slug: isValidSlug(item.slug) ? item.slug : null,
        projectId: typeof item.projectId === 'string' && item.projectId.trim()
          ? item.projectId.trim()
          : projectIdFor(path.resolve(projectDir)),
        projectUuid: isValidProjectUuid(item.projectUuid) ? item.projectUuid.trim().toLowerCase() : null,
        projectDir,
        profileDir: typeof item.profileDir === 'string' && item.profileDir.trim() ? item.profileDir : null,
        title: typeof item.title === 'string' && item.title.trim() ? item.title.trim() : null,
        iteration: normalizeIteration(item.iteration),
        lastUsedAt: typeof item.lastUsedAt === 'string' && item.lastUsedAt.trim() ? item.lastUsedAt : null,
        stage: normalizeProjectStage(item.stage),
        stageOrder: normalizeStageOrder(item.stageOrder),
      });
    }
    return { version: RECENT_PROJECTS_VERSION, projects };
  } catch (error) {
    if (error instanceof SyntaxError) {
      logUnexpected('解析 recent-projects.json 失败，已降级为空列表', error);
      return { version: RECENT_PROJECTS_VERSION, projects: [] };
    }
    if (isExpectedErrorCode(error, FS_MISSING_CODES)) {
      return { version: RECENT_PROJECTS_VERSION, projects: [] };
    }
    throw error;
  }
}

/** @param {string} file @param {unknown} payload @param {() => Promise<boolean>} verifyLock */
async function writeRecentProjectsAtomically(file, payload, verifyLock) {
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true });
  const tmpFile = path.join(dir, `.recent-projects.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  try {
    await writeFile(tmpFile, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
    if (!(await verifyLock())) throw new LockLostError();
    await rename(tmpFile, file);
  } catch (error) {
    await unlinkQuietly(tmpFile, '清理临时登记表文件失败');
    throw error;
  }
}

/**
 * @template T
 * @param {() => Promise<T>} run
 * @returns {Promise<T>}
 */
function enqueueRecentWrite(run) {
  const task = recentWriteQueue.then(run, run);
  recentWriteQueue = task.then(() => undefined, () => undefined);
  return task;
}

/** @param {{ miyooHomeDir?: string, pluginRoot?: string }} [options] */
export async function cleanRecentProjects({ miyooHomeDir, pluginRoot } = {}) {
  const file = recentProjectsFilePath(miyooHomeDir);
  const preInfo = await ignoreExpectedError(() => lstat(file), FS_MISSING_CODES, null);
  if (!preInfo || !preInfo.isFile() || preInfo.isSymbolicLink()) {
    return { version: RECENT_PROJECTS_VERSION, projects: [], removed: [], cleaned: false };
  }

  return enqueueRecentWrite(() => withRegistryLock(miyooHomeDir, async ({ verifyLock }) => {
    const info = await ignoreExpectedError(() => lstat(file), FS_MISSING_CODES, null);
    if (!info || !info.isFile() || info.isSymbolicLink()) {
      return { version: RECENT_PROJECTS_VERSION, projects: [], removed: [], cleaned: false };
    }
    let parsed;
    try {
      parsed = await readJsonFileOptional(file, '读取 recent-projects.json');
    } catch (error) {
      if (isExpectedErrorCode(error, FS_MISSING_CODES)) {
        return { version: RECENT_PROJECTS_VERSION, projects: [], removed: [], cleaned: false };
      }
      throw error;
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.projects)) {
      return { version: RECENT_PROJECTS_VERSION, projects: [], removed: [], cleaned: false };
    }

    const existing = await readRecentProjects({ miyooHomeDir });
    const kept = [];
    const removed = [];
    for (const item of existing.projects) {
      if (await isBuiltinExampleProject(item.projectDir, { pluginRoot })) removed.push(item);
      else kept.push(item);
    }

    if (removed.length === 0 && kept.length === parsed.projects.length) {
      return { version: RECENT_PROJECTS_VERSION, projects: kept, removed: [], cleaned: false };
    }

    await writeRecentProjectsAtomically(file, { version: RECENT_PROJECTS_VERSION, projects: kept }, verifyLock);
    return { version: RECENT_PROJECTS_VERSION, projects: kept, removed, cleaned: true };
  }));
}

/** @param {{ projectDir?: string | null, projectUuid?: string | null, miyooHomeDir?: string }} [options] */
export const resolveRelocatedRecentProject = (options = {}) => resolveRelocatedRecentProjectWithDeps({
  ...options, readRecentProjects, readCanvasMeta, samePath,
});

/** @param {{ projectDir?: string | null, projectUuid?: string | null, miyooHomeDir?: string }} [options] */
export const syncRecentProjectUuid = (options = {}) => syncRecentProjectUuidWithDeps({
  ...options, version: RECENT_PROJECTS_VERSION, enqueueRecentWrite, withRegistryLock, readRecentProjects, writeAtomically: writeRecentProjectsAtomically, samePath,
});

/** @param {{ projectDir?: string, profileDir?: string | null, projectId?: string, projectUuid?: string | null, slug?: string, title?: string, miyooHomeDir?: string, pluginRoot?: string }} [options] */
export function recordRecentProject({ projectDir, profileDir = null, projectId, projectUuid = null, slug, title, miyooHomeDir, pluginRoot } = {}) {
  return enqueueRecentWrite(() => withRegistryLock(miyooHomeDir, async ({ verifyLock }) => {
    if (!projectDir || typeof projectDir !== 'string' || !projectDir.trim()) return null;
    if (await isBuiltinExampleProject(projectDir, { pluginRoot })) return null;

    const resolvedProjectDir = await ignoreExpectedError(() => realpath(projectDir), FS_MISSING_CODES, path.resolve(projectDir));
    if (await isBuiltinExampleProject(resolvedProjectDir, { pluginRoot })) return null;

    const canvasMeta = await readCanvasMeta(resolvedProjectDir);
    const resolvedProjectUuid = isValidProjectUuid(projectUuid)
      ? projectUuid.trim().toLowerCase()
      : canvasMeta.projectUuid;

    const resolvedProjectId = typeof projectId === 'string' && projectId.trim()
      ? projectId.trim()
      : projectIdFor(resolvedProjectDir);

    const existing = await readRecentProjects({ miyooHomeDir });
    /** @type {import('./project-stage.mjs').RecentProjectRecord | null} */
    let matched = null;
    /** @type {import('./project-stage.mjs').RecentProjectRecord[]} */
    const restRaw = [];
    for (const item of existing.projects) {
      if (!matched && await samePath(item.projectDir, resolvedProjectDir)) matched = item;
      else if (!(await isBuiltinExampleProject(item.projectDir, { pluginRoot }))) restRaw.push(item);
    }
    if (!matched && resolvedProjectUuid) {
      for (let i = 0; i < restRaw.length; i += 1) {
        const candidate = restRaw[i];
        if (candidate.projectUuid !== resolvedProjectUuid) continue;
        if (await hasValidCanvasProject(candidate.projectDir)) continue;
        matched = candidate;
        restRaw.splice(i, 1);
        break;
      }
    }

    const explicitProfileDir = profileDir
      ? await ignoreExpectedError(() => realpath(profileDir), FS_MISSING_CODES, path.resolve(profileDir))
      : null;
    const resolvedProfileDir = explicitProfileDir
      ?? (matched?.profileDir ? await resolveValidatedManagedProfileDir(matched.profileDir, miyooHomeDir) : null);

    /** @type {import('./project-stage.mjs').RecentProjectRecord[]} */
    const rest = [];
    const allocatedOthers = restRaw.filter(item => item.slug);
    for (const item of restRaw) {
      if (item.slug) {
        rest.push(item);
        continue;
      }
      const itemProfileSlug = await readProfileSlug(item.profileDir);
      let backfilledSlug = null;
      try {
        backfilledSlug = allocateSlugInList(item.projectDir, allocatedOthers, { profileSlug: itemProfileSlug });
      } catch (error) {
        logUnexpected('回填历史项目短名失败', error);
      }
      const updatedItem = backfilledSlug ? { ...item, slug: backfilledSlug } : item;
      if (backfilledSlug) allocatedOthers.push(updatedItem);
      rest.push(updatedItem);
    }

    const profileSlug = await readProfileSlug(resolvedProfileDir);
    const resolvedSlug = allocateSlugInList(resolvedProjectDir, rest, {
      explicitSlug: slug,
      profileSlug,
      matchedSlug: matched?.slug,
    });
    const resolvedTitle = (typeof title === 'string' && title.trim() ? title.trim() : null)
      ?? canvasMeta.title
      ?? matched?.title
      ?? path.basename(resolvedProjectDir);
    const resolvedIteration = canvasMeta.iteration ?? normalizeIteration(matched?.iteration);

    const entry = {
      slug: resolvedSlug,
      projectId: resolvedProjectId,
      projectUuid: resolvedProjectUuid ?? (isValidProjectUuid(matched?.projectUuid) ? matched.projectUuid.trim().toLowerCase() : null),
      projectDir: resolvedProjectDir,
      profileDir: resolvedProfileDir,
      title: resolvedTitle,
      iteration: resolvedIteration,
      lastUsedAt: new Date().toISOString(),
      stage: matched ? normalizeProjectStage(matched.stage) : DEFAULT_PROJECT_STAGE,
      stageOrder: matched ? normalizeStageOrder(matched.stageOrder) : null,
    };
    const next = {
      version: RECENT_PROJECTS_VERSION,
      projects: [entry, ...rest].slice(0, MAX_RECENT_PROJECTS),
    };
    await writeRecentProjectsAtomically(recentProjectsFilePath(miyooHomeDir), next, verifyLock);
    return entry;
  }));
}

/** @param {{ slug?: string, stage?: unknown, orderedSlugs?: unknown, miyooHomeDir?: string, fallbackEntry?: Partial<import('./project-stage.mjs').RecentProjectRecord> | null }} [options] */
export function updateRecentProjectStage({ slug, stage, orderedSlugs, miyooHomeDir, fallbackEntry } = {}) {
  return enqueueRecentWrite(() => withRegistryLock(miyooHomeDir, async ({ verifyLock }) => {
    if (typeof slug !== 'string' || !slug.trim()) throw Object.assign(new Error('项目短名无效'), { code: 'INVALID_SLUG' });
    if (!isValidProjectStage(stage)) throw Object.assign(new Error('项目阶段参数无效'), { code: 'INVALID_STAGE' });
    if (orderedSlugs !== undefined && (!Array.isArray(orderedSlugs) || !orderedSlugs.every(item => typeof item === 'string'))) {
      throw Object.assign(new Error('orderedSlugs 必须是字符串数组'), { code: 'INVALID_ORDERED_SLUGS' });
    }
    const existing = await readRecentProjects({ miyooHomeDir });
    const result = await applyProjectStageUpdate(existing.projects, {
      slug,
      stage: /** @type {string} */ (stage),
      orderedSlugs: /** @type {string[] | undefined} */ (orderedSlugs),
      fallbackEntry,
      maxProjects: MAX_RECENT_PROJECTS,
      isBuiltinProject: dir => isBuiltinExampleProject(dir),
      samePath,
    });
    if (!result) return null;
    await writeRecentProjectsAtomically(recentProjectsFilePath(miyooHomeDir), { version: RECENT_PROJECTS_VERSION, projects: result.projects }, verifyLock);
    return result;
  }));
}
