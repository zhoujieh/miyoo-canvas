import { randomBytes } from 'node:crypto';
import { accessSync, constants } from 'node:fs';
import { link, lstat, mkdir, readFile, readlink, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { normalizeSlashes, pidAlive } from './control-process.mjs';
import {
  RESERVED_SLUGS,
  SLUG_MAX_LENGTH,
  deriveBaseSlug,
  hasValidCanvasProject,
  isValidSlug,
  normalizeSlugSegment,
  projectIdFor,
  recentProjectsFilePath,
  truncateSlug,
} from './project-location.mjs';

export { hasValidCanvasProject };

const RECENT_PROJECTS_VERSION = 1;
const MAX_RECENT_PROJECTS = 20;
const REGISTRY_LOCK_TIMEOUT_MS = 6000;
const REGISTRY_LOCK_STALE_MS = 4000;
let recentWriteQueue = Promise.resolve();

class LockLostError extends Error {
  constructor() {
    super('登记表锁已被其他进程接管');
    this.name = 'LockLostError';
  }
}

function resolveRepoExampleDirs() {
  const candidates = [
    fileURLToPath(new URL('../../../assets/starter-project/', import.meta.url)),
    fileURLToPath(new URL('../../assets/starter-project/', import.meta.url)),
    fileURLToPath(new URL('../test/fixtures/schema-v0/', import.meta.url)),
  ];
  const existing = candidates.filter(dir => {
    try {
      accessSync(path.join(dir, 'canvas', 'canvas.json'), constants.R_OK);
      return true;
    } catch {
      return false;
    }
  });
  return existing.length ? existing : candidates;
}

export async function samePath(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  try {
    return await realpath(a) === await realpath(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

const PLUGIN_EXAMPLE_PATH_RE = /(?:^|\/)plugins\/zhoujieh\.miyoo-(?:ux-)?canvas\/[^/]+\/(?:examples|assets\/starter-project)(?:\/|$)/i;
const miyooPluginIds = new Set(['miyoo-canvas', 'miyoo-ux-canvas']);
const BUNDLED_EXAMPLE_SUBDIR = 'schema-v0';
const BUNDLED_STARTER_SUBDIR = 'starter-project';

let cachedInstalledPluginRoot;
async function readInstalledPluginRoot() {
  if (cachedInstalledPluginRoot !== undefined) return cachedInstalledPluginRoot;
  for (const rel of ['./version.json', '../version.json']) {
    try {
      const parsed = JSON.parse(await readFile(fileURLToPath(new URL(rel, import.meta.url)), 'utf8'));
      if (typeof parsed?.pluginRoot === 'string' && parsed.pluginRoot.trim()) {
        cachedInstalledPluginRoot = parsed.pluginRoot.trim();
        return cachedInstalledPluginRoot;
      }
    } catch { /* ignore */ }
  }
  cachedInstalledPluginRoot = null;
  return null;
}

async function hasBundledPluginExampleMarker(targetPath) {
  const resolvedTarget = path.resolve(targetPath);
  const baseName = path.basename(resolvedTarget);
  const parentDir = path.dirname(resolvedTarget);
  const parentName = path.basename(parentDir);

  if (baseName === BUNDLED_STARTER_SUBDIR && parentName === 'assets') {
    const pluginDir = path.dirname(parentDir);
    if (pluginDir === parentDir) return false;
    try {
      const parsed = JSON.parse(await readFile(path.join(pluginDir, 'orca-plugin.json'), 'utf8'));
      return miyooPluginIds.has(parsed?.id);
    } catch {
      return false;
    }
  }

  if (baseName !== BUNDLED_EXAMPLE_SUBDIR || parentName !== 'examples') return false;
  const pluginDir = path.dirname(parentDir);
  if (pluginDir === parentDir) return false;
  if (await lstat(path.join(pluginDir, '.git')).catch(() => null)) return false;
  try {
    const parsed = JSON.parse(await readFile(path.join(pluginDir, 'orca-plugin.json'), 'utf8'));
    return miyooPluginIds.has(parsed?.id);
  } catch {
    return false;
  }
}

export async function directoryExists(dirPath) {
  if (!dirPath || typeof dirPath !== 'string' || !dirPath.trim()) return false;
  try {
    const info = await stat(dirPath);
    return info.isDirectory();
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false;
    return true;
  }
}

export async function isBuiltinExampleProject(projectDir, { pluginRoot } = {}) {
  if (!projectDir || typeof projectDir !== 'string' || !projectDir.trim()) return false;
  const rawResolved = path.resolve(projectDir);
  const realResolved = await realpath(projectDir).catch(() => null);
  const linkResolved = realResolved
    ? null
    : await readlink(rawResolved).then(target => path.resolve(path.dirname(rawResolved), target)).catch(() => null);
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

async function readProfileSlug(profileDir) {
  if (!profileDir) return null;
  try {
    const parsed = JSON.parse(await readFile(path.join(profileDir, 'profile.json'), 'utf8'));
    return isValidSlug(parsed?.slug) ? parsed.slug : null;
  } catch {
    return null;
  }
}

async function readCanvasTitle(projectDir) {
  if (!projectDir) return null;
  try {
    const parsed = JSON.parse(await readFile(path.join(projectDir, 'canvas', 'canvas.json'), 'utf8'));
    return typeof parsed?.title === 'string' && parsed.title.trim() ? parsed.title.trim() : null;
  } catch {
    return null;
  }
}

async function tryAcquireLockFile(lockFile, owner) {
  const candidate = `${lockFile}.${owner.token}.tmp`;
  await writeFile(candidate, JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
  try {
    await link(candidate, lockFile);
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return false;
  } finally {
    await unlink(candidate).catch(() => {});
  }
}

async function readLockSnapshot(lockFile) {
  const info = await lstat(lockFile).catch(() => null);
  if (!info) return null;
  const raw = await readFile(lockFile, 'utf8').catch(() => '');
  let parsed = null;
  try { parsed = raw ? JSON.parse(raw) : null; } catch { parsed = null; }
  const staleByPid = Number.isSafeInteger(parsed?.pid) && !pidAlive(parsed.pid);
  const staleByTime = Number.isFinite(parsed?.createdAt)
    ? Date.now() - parsed.createdAt > REGISTRY_LOCK_STALE_MS
    : Date.now() - info.mtimeMs > 2000;
  return {
    raw,
    token: typeof parsed?.token === 'string' && parsed.token ? parsed.token : null,
    stale: staleByPid || staleByTime,
    guardKey: (typeof parsed?.token === 'string' && parsed.token) || `corrupt-${Math.floor(info.mtimeMs)}`,
  };
}

async function reclaimStaleLock(lockFile) {
  const snap = await readLockSnapshot(lockFile);
  if (!snap || !snap.stale) return false;
  const guard = `${lockFile}.reap.${snap.guardKey}`;
  const reaper = { pid: process.pid, createdAt: Date.now(), token: randomBytes(12).toString('hex') };
  if (!(await tryAcquireLockFile(guard, reaper))) {
    const guardSnap = await readLockSnapshot(guard);
    if (guardSnap?.stale) {
      await unlink(guard).catch(() => {});
    }
    return false;
  }
  try {
    const current = await readLockSnapshot(lockFile);
    if (!current || current.raw !== snap.raw || !current.stale) return false;
    await unlink(lockFile).catch(() => {});
    return true;
  } finally {
    await unlink(guard).catch(() => {});
  }
}

export async function withRegistryLock(miyooHomeDir, fn) {
  const file = recentProjectsFilePath(miyooHomeDir);
  const dir = path.dirname(file);
  const lockFile = file + '.lock';
  await mkdir(dir, { recursive: true });
  const deadline = performance.now() + REGISTRY_LOCK_TIMEOUT_MS;

  while (true) {
    const token = randomBytes(12).toString('hex');
    let acquired = false;
    while (!acquired) {
      const owner = { pid: process.pid, createdAt: Date.now(), token };
      if (await tryAcquireLockFile(lockFile, owner)) {
        acquired = true;
        break;
      }
      if (await reclaimStaleLock(lockFile)) continue;
      if (performance.now() >= deadline) {
        throw new Error('等待项目登记表锁超时');
      }
      await delay(15 + Math.floor(Math.random() * 15));
    }

    const verifyLock = async () => {
      const held = await readFile(lockFile, 'utf8').then(JSON.parse).catch(() => null);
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
      if (await verifyLock()) {
        await unlink(lockFile).catch(() => {});
      }
    }
  }
}

export function allocateSlugInList(projectDir, existingEntries, { explicitSlug, profileSlug, matchedSlug } = {}) {
  const taken = new Set(existingEntries.map(item => item.slug).filter(Boolean));
  if (explicitSlug !== undefined) {
    const valid = deriveBaseSlug(projectDir, explicitSlug);
    if (taken.has(valid)) {
      const owner = existingEntries.find(item => item.slug === valid);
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

export async function readRecentProjects({ miyooHomeDir } = {}) {
  const file = recentProjectsFilePath(miyooHomeDir);
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink()) {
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
      const resolvedId = typeof item.projectId === 'string' && item.projectId.trim()
        ? item.projectId.trim()
        : projectIdFor(path.resolve(projectDir));
      const profileDir = typeof item.profileDir === 'string' && item.profileDir.trim() ? item.profileDir : null;
      const slug = isValidSlug(item.slug) ? item.slug : null;
      const title = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : null;
      projects.push({
        slug,
        projectId: resolvedId,
        projectDir,
        profileDir,
        title,
        lastUsedAt: typeof item.lastUsedAt === 'string' && item.lastUsedAt.trim() ? item.lastUsedAt : null,
      });
    }
    return { version: RECENT_PROJECTS_VERSION, projects };
  } catch {
    return { version: RECENT_PROJECTS_VERSION, projects: [] };
  }
}

async function writeRecentProjectsAtomically(file, payload, verifyLock) {
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true });
  const tmpFile = path.join(dir, `.recent-projects.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  try {
    await writeFile(tmpFile, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
    if (!(await verifyLock())) throw new LockLostError();
    await rename(tmpFile, file);
  } catch (error) {
    await unlink(tmpFile).catch(() => {});
    throw error;
  }
}

export async function cleanRecentProjects({ miyooHomeDir, pluginRoot } = {}) {
  const file = recentProjectsFilePath(miyooHomeDir);
  const preInfo = await lstat(file).catch(() => null);
  if (!preInfo || !preInfo.isFile() || preInfo.isSymbolicLink()) {
    return { version: RECENT_PROJECTS_VERSION, projects: [], removed: [], cleaned: false };
  }

  const run = () => withRegistryLock(miyooHomeDir, async ({ verifyLock }) => {
    const info = await lstat(file).catch(() => null);
    if (!info || !info.isFile() || info.isSymbolicLink()) {
      return { version: RECENT_PROJECTS_VERSION, projects: [], removed: [], cleaned: false };
    }
    let parsed;
    try {
      parsed = JSON.parse(await readFile(file, 'utf8'));
    } catch {
      return { version: RECENT_PROJECTS_VERSION, projects: [], removed: [], cleaned: false };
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
  });
  const task = recentWriteQueue.then(run, run);
  recentWriteQueue = task.catch(() => {});
  return task;
}

export function recordRecentProject({ projectDir, profileDir = null, projectId, slug, title, miyooHomeDir, pluginRoot } = {}) {
  const run = () => withRegistryLock(miyooHomeDir, async ({ verifyLock }) => {
    if (!projectDir || typeof projectDir !== 'string' || !projectDir.trim()) return null;
    if (await isBuiltinExampleProject(projectDir, { pluginRoot })) return null;

    const resolvedProjectDir = await realpath(projectDir).catch(() => path.resolve(projectDir));
    if (await isBuiltinExampleProject(resolvedProjectDir, { pluginRoot })) return null;

    const resolvedProfileDir = profileDir
      ? await realpath(profileDir).catch(() => path.resolve(profileDir))
      : null;
    const resolvedProjectId = typeof projectId === 'string' && projectId.trim()
      ? projectId.trim()
      : projectIdFor(resolvedProjectDir);

    const existing = await readRecentProjects({ miyooHomeDir });
    let matched = null;
    const restRaw = [];
    for (const item of existing.projects) {
      if (!matched && await samePath(item.projectDir, resolvedProjectDir)) {
        matched = item;
      } else if (!(await isBuiltinExampleProject(item.projectDir, { pluginRoot }))) {
        restRaw.push(item);
      }
    }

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
      } catch {
        backfilledSlug = null;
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
      ?? (await readCanvasTitle(resolvedProjectDir))
      ?? matched?.title
      ?? path.basename(resolvedProjectDir);

    const entry = {
      slug: resolvedSlug,
      projectId: resolvedProjectId,
      projectDir: resolvedProjectDir,
      profileDir: resolvedProfileDir,
      title: resolvedTitle,
      lastUsedAt: new Date().toISOString(),
    };
    const next = {
      version: RECENT_PROJECTS_VERSION,
      projects: [entry, ...rest].slice(0, MAX_RECENT_PROJECTS),
    };

    const file = recentProjectsFilePath(miyooHomeDir);
    await writeRecentProjectsAtomically(file, next, verifyLock);
    return entry;
  });
  const task = recentWriteQueue.then(run, run);
  recentWriteQueue = task.catch(() => {});
  return task;
}
