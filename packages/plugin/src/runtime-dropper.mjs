// @ts-check
import { constants, existsSync } from 'node:fs';
import {
  access,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { disposeQuietly, ignoreExpectedError, isExpectedErrorCode } from '@miyoo/schema/errors';
import { pidAlive, runtimeDir } from '@miyoo/schema/host';
import { PLUGIN_VERSION as RUNTIME_VERSION } from './plugin-version.mjs';
import { logPluginError } from './plugin-log.mjs';
import { compareSemver } from './update-helper.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MISSING_PATH_CODES = /** @type {const} */ (['ENOENT', 'ENOTDIR']);
const MISSING_LINK_CODES = /** @type {const} */ (['ENOENT', 'EINVAL']);

/**
 * Resolve plugin root across monorepo source (`packages/plugin/src`),
 * package build (`packages/plugin/dist`), and slim release (`worker/`).
 * @param {string} [here]
 * @returns {string}
 */
export function resolvePluginRoot(here = HERE) {
  const parent = path.resolve(here, '..');
  if (existsSync(path.join(parent, 'orca-plugin.json')) || existsSync(path.join(parent, 'packages', 'mcp', 'dist'))) {
    return parent;
  }
  const workspaceRoot = path.resolve(here, '..', '..', '..');
  if (existsSync(path.join(workspaceRoot, 'orca-plugin.json')) || existsSync(path.join(workspaceRoot, 'packages', 'mcp', 'dist'))) {
    return workspaceRoot;
  }
  return parent;
}

export const PLUGIN_ROOT = resolvePluginRoot(HERE);

const CORE_RUNTIME_FILES = [
  'mcp-stdio.mjs',
  'guide.md',
  'server/server.mjs',
  'server/bridge.js',
  'canvas-dist/index.html',
  'canvas-dist/workspace.js',
  'canvas-dist/workspace.css',
];

const RUNTIME_ENTRYPOINTS = ['mcp-stdio.mjs', 'guide.md', 'schema', 'stage-kit', 'server', 'canvas-dist', 'version.json'];
const DEFAULT_KEEP_RELEASES = 3;
const DEFAULT_RELEASE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LOCAL_RELEASE_MAX_AGE_MS = 20 * 60 * 1000;

/**
 * 判断释放目录或版本号是否属于本地开发同步副本（含 `-local.`）
 * @param {unknown} nameOrVersion
 * @returns {boolean}
 */
function isLocalDevRelease(nameOrVersion) {
  return typeof nameOrVersion === 'string' && nameOrVersion.includes('-local.');
}

/**
 * @param {unknown} name
 * @returns {number | null}
 */
export function parseTempRuntimeOwnerPid(name) {
  if (typeof name !== 'string' || !name) return null;
  const stagingOrCurrent = /^\.?(?:staging|current\.tmp)-(\d+)(?:-|$)/.exec(name);
  if (stagingOrCurrent) {
    const pid = Number(stagingOrCurrent[1]);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  }
  const linkWithTs = /^\.?link\.tmp-.+?-(\d+)-\d+-[A-Za-z0-9]+$/.exec(name);
  if (linkWithTs) {
    const pid = Number(linkWithTs[1]);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  }
  const linkFallback = /^\.?link\.tmp-.+?-(\d+)-[^-]+$/.exec(name);
  if (linkFallback) {
    const pid = Number(linkFallback[1]);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  }
  return null;
}

/**
 * @param {string} targetPath
 * @returns {Promise<boolean>}
 */
async function existsNonEmptyReadable(targetPath) {
  try {
    await access(targetPath, constants.R_OK);
    const info = await stat(targetPath);
    return info.isFile() && info.size > 0;
  } catch (error) {
    if (!isExpectedErrorCode(error, MISSING_PATH_CODES)) {
      logPluginError(`检查运行时文件可读性失败 (${path.basename(targetPath)})`, error);
    }
    return false;
  }
}

/**
 * @param {string} srcDir
 * @param {string} dstDir
 * @returns {Promise<void>}
 */
async function copyDirFiles(srcDir, dstDir) {
  await mkdir(dstDir, { recursive: true });
  const entries = await readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      await copyDirFiles(src, dst);
    } else if (entry.isFile()) {
      await copyFile(src, dst);
    }
  }
}

/**
 * @param {string} dir
 * @param {string} [prefix]
 * @param {Set<string>} [exclude]
 * @returns {Promise<string[]>}
 */
async function listRelativeFiles(dir, prefix = '', exclude = new Set()) {
  const entries = await ignoreExpectedError(
    () => readdir(dir, { withFileTypes: true }),
    MISSING_PATH_CODES,
    /** @type {import('node:fs').Dirent[]} */ ([]),
  );
  /** @type {string[]} */
  const files = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (exclude.has(rel)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await listRelativeFiles(full, rel, exclude));
    } else if (entry.isFile()) {
      files.push(rel);
    }
  }
  return files;
}

/**
 * @param {string} target
 * @param {string} linkPath
 * @param {'dir' | 'file' | 'junction' | null | undefined} [type]
 * @returns {Promise<void>}
 */
async function atomicSymlink(target, linkPath, type = undefined) {
  const dir = path.dirname(linkPath);
  const name = path.basename(linkPath);
  const tmpLink = path.join(dir, `.link.tmp-${name}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  const existing = await ignoreExpectedError(() => lstat(linkPath), MISSING_PATH_CODES, null);
  if (existing?.isSymbolicLink()) {
    const currentTarget = await ignoreExpectedError(() => readlink(linkPath), MISSING_LINK_CODES, null);
    if (currentTarget === target) return;
  }
  await symlink(target, tmpLink, type);
  if (existing && !existing.isSymbolicLink()) {
    // 兼容从旧版非符号链接布局升级：先清理实体目录/文件后再原子替换。
    await rm(linkPath, { recursive: true, force: true });
  }
  try {
    await rename(tmpLink, linkPath);
  } catch (error) {
    await disposeQuietly(
      () => rm(tmpLink, { force: true }),
      (err) => logPluginError(`清理临时符号链接失败 (${name})`, err),
    );
    throw error;
  }
}

/**
 * @param {string} runtime
 * @param {string} activeReleaseName
 * @param {{ keepReleases?: number, releaseMaxAgeMs?: number, localReleaseMaxAgeMs?: number }} [options]
 * @returns {Promise<void>}
 */
async function cleanupRuntimeLeftovers(runtime, activeReleaseName, {
  keepReleases = DEFAULT_KEEP_RELEASES,
  releaseMaxAgeMs = DEFAULT_RELEASE_MAX_AGE_MS,
  localReleaseMaxAgeMs = DEFAULT_LOCAL_RELEASE_MAX_AGE_MS,
} = {}) {
  const now = Date.now();
  const topEntries = await ignoreExpectedError(
    () => readdir(runtime, { withFileTypes: true }),
    MISSING_PATH_CODES,
    /** @type {import('node:fs').Dirent[]} */ ([]),
  );
  for (const entry of topEntries) {
    const ownerPid = parseTempRuntimeOwnerPid(entry.name);
    if (!ownerPid) continue;
    const full = path.join(runtime, entry.name);
    const info = await ignoreExpectedError(() => lstat(full), MISSING_PATH_CODES, null);
    if (!info) continue;
    if (!pidAlive(ownerPid) || now - info.mtimeMs > 5000) {
      await disposeQuietly(
        () => rm(full, { recursive: true, force: true }),
        (err) => logPluginError(`清理过期临时运行时目录失败 (${entry.name})`, err),
      );
    }
  }

  const releasesDir = path.join(runtime, 'releases');
  const activeTarget = await ignoreExpectedError(
    () => readlink(path.join(runtime, 'current')),
    MISSING_LINK_CODES,
    null,
  );
  const activeFromLink = activeTarget ? path.basename(activeTarget) : activeReleaseName;
  const releases = await ignoreExpectedError(
    () => readdir(releasesDir, { withFileTypes: true }),
    MISSING_PATH_CODES,
    /** @type {import('node:fs').Dirent[]} */ ([]),
  );
  /** @type {Array<{ name: string, full: string, mtimeMs: number }>} */
  const releaseEntries = [];
  for (const entry of releases) {
    if (!entry.isDirectory()) continue;
    const full = path.join(releasesDir, entry.name);
    const info = await ignoreExpectedError(() => lstat(full), MISSING_PATH_CODES, null);
    if (!info) continue;
    releaseEntries.push({ name: entry.name, full, mtimeMs: info.mtimeMs });
  }
  releaseEntries.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  const recentNames = new Set(releaseEntries.slice(0, Math.max(0, keepReleases)).map(item => item.name));

  for (const item of releaseEntries) {
    if (item.name === activeReleaseName || item.name === activeFromLink) continue;
    if (recentNames.has(item.name)) continue;
    const maxAgeMs = isLocalDevRelease(item.name) ? localReleaseMaxAgeMs : releaseMaxAgeMs;
    if (now - item.mtimeMs >= maxAgeMs) {
      await disposeQuietly(
        () => rm(item.full, { recursive: true, force: true }),
        (err) => logPluginError(`清理历史运行时版本失败 (${item.name})`, err),
      );
    }
  }
}

/**
 * @param {{
 *   pluginRoot: string,
 *   runtime: string,
 *   installedVersion: string | null,
 *   installedSource: string | null,
 *   targetVersion: string,
 *   source: string | null,
 *   currentStat: any,
 *   allPresent: boolean,
 *   corePresent: boolean,
 * }} ctx
 * @returns {Promise<{ runtime: string, updated: false, version: string, skippedReason?: string } | null>}
 */
async function checkSkipRuntimeDrop({
  pluginRoot,
  runtime,
  installedVersion,
  installedSource,
  targetVersion,
  source,
  currentStat,
  allPresent,
  corePresent,
}) {
  if (installedVersion && compareSemver(installedVersion, targetVersion) > 0) {
    return { runtime, updated: false, version: installedVersion, skippedReason: 'older-version' };
  }
  const gitEntryStat = await ignoreExpectedError(() => lstat(path.join(pluginRoot, '.git')), MISSING_PATH_CODES, null);
  const isDefaultGlobalRuntime = path.resolve(runtime) === path.resolve(os.homedir(), '.miyoo', 'runtime');
  const hasExistingRuntime = installedVersion !== null || Boolean(currentStat?.isSymbolicLink());
  if (gitEntryStat?.isFile() && (isDefaultGlobalRuntime || hasExistingRuntime)) {
    return { runtime, updated: false, version: installedVersion ?? targetVersion, skippedReason: 'linked-worktree' };
  }
  if (installedSource === 'local-main' && installedVersion === targetVersion && !source && corePresent) {
    return { runtime, updated: false, version: installedVersion, skippedReason: 'local-main-protected' };
  }
  if (installedVersion === targetVersion && allPresent) {
    return { runtime, updated: false, version: targetVersion };
  }
  return null;
}

/**
 * @param {{
 *   runtime: string,
 *   releasesDir: string,
 *   pluginRoot: string,
 *   mcpDist: string,
 *   serverDist: string,
 *   canvasDist: string,
 *   manifestPath: string,
 *   manifest: any,
 *   requiredRelatives: string[],
 *   targetVersion: string,
 *   releaseName: string,
 *   token: string,
 *   source: string | null,
 *   commit: string | null,
 * }} ctx
 */
async function stageRuntimeRelease({
  runtime,
  releasesDir,
  pluginRoot,
  mcpDist,
  serverDist,
  canvasDist,
  manifestPath,
  manifest,
  requiredRelatives,
  targetVersion,
  releaseName,
  token,
  source,
  commit,
}) {
  const stagingDir = path.join(runtime, `.staging-${token}`);
  const releaseDir = path.join(releasesDir, releaseName);
  try {
    await mkdir(stagingDir, { recursive: true });
    await Promise.all([
      copyFile(path.join(mcpDist, 'mcp-stdio.mjs'), path.join(stagingDir, 'mcp-stdio.mjs')),
      copyFile(path.join(mcpDist, 'guide.md'), path.join(stagingDir, 'guide.md')),
      ...(manifest ? [copyFile(manifestPath, path.join(stagingDir, 'runtime-manifest.json'))] : []),
      copyDirFiles(path.join(mcpDist, 'schema'), path.join(stagingDir, 'schema')),
      ...(await existsNonEmptyReadable(path.join(mcpDist, 'stage-kit', 'miyoo-stage-kit.js'))
        ? [copyDirFiles(path.join(mcpDist, 'stage-kit'), path.join(stagingDir, 'stage-kit'))]
        : []),
      copyDirFiles(serverDist, path.join(stagingDir, 'server')),
      copyDirFiles(canvasDist, path.join(stagingDir, 'canvas-dist')),
    ]);

    const checks = await Promise.all(requiredRelatives.map(async rel => ({
      rel,
      ok: await existsNonEmptyReadable(path.join(stagingDir, rel)),
    })));
    const missing = checks.filter(item => !item.ok).map(item => item.rel);
    if (missing.length) {
      throw new Error(`运行时落盘校验失败，缺少或为空的文件: ${missing.join(', ')}`);
    }

    // 所有文件写完并校验通过后，最后写入 version.json（含 pluginRoot 供安装版运行时识别自带示例）。
    const versionPayload = {
      version: targetVersion,
      release: releaseName,
      pluginRoot: path.resolve(pluginRoot),
      ...(source ? { source } : {}),
      ...(commit ? { commit } : {}),
    };
    await writeFile(
      path.join(stagingDir, 'version.json'),
      JSON.stringify(versionPayload, null, 2) + '\n',
      'utf8',
    );
    await rename(stagingDir, releaseDir);
  } catch (error) {
    await disposeQuietly(
      () => rm(stagingDir, { recursive: true, force: true }),
      (err) => logPluginError('清理 staging 目录失败', err),
    );
    throw error;
  }
}

/**
 * @param {string} [pluginRoot]
 * @param {{
 *   version?: string,
 *   force?: boolean,
 *   source?: string,
 *   commit?: string,
 *   keepReleases?: number,
 *   releaseMaxAgeMs?: number,
 *   localReleaseMaxAgeMs?: number,
 * }} [options]
 * @returns {Promise<{ runtime: string, updated: boolean, version: string, release?: string, skippedReason?: string }>}
 */
export async function ensureRuntimeDropped(pluginRoot = PLUGIN_ROOT, options = {}) {
  const runtime = runtimeDir(undefined);
  const mcpDist = path.join(pluginRoot, 'packages', 'mcp', 'dist');
  const serverDist = path.join(pluginRoot, 'packages', 'server', 'dist');
  const canvasDist = path.join(pluginRoot, 'packages', 'canvas', 'dist');
  const manifestPath = path.join(mcpDist, 'runtime-manifest.json');
  /** @type {{ version?: string, requiredFiles?: string[] } | null} */
  let manifest = null;
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  } catch (error) {
    if (!isExpectedErrorCode(error, MISSING_PATH_CODES)) {
      logPluginError('读取 runtime-manifest.json 失败', error);
    }
  }
  const targetVersion = options.version ?? manifest?.version ?? RUNTIME_VERSION;
  const force = options.force === true;
  const source = typeof options.source === 'string' && options.source.trim() ? options.source.trim() : null;
  const commit = typeof options.commit === 'string' && options.commit.trim() ? options.commit.trim() : null;
  const keepReleases = options.keepReleases ?? DEFAULT_KEEP_RELEASES;
  const releaseMaxAgeMs = options.releaseMaxAgeMs ?? DEFAULT_RELEASE_MAX_AGE_MS;
  const localReleaseMaxAgeMs = options.localReleaseMaxAgeMs ?? DEFAULT_LOCAL_RELEASE_MAX_AGE_MS;

  const discoveredFiles = [
    ...await listRelativeFiles(mcpDist, '', new Set(['runtime-manifest.json'])),
    ...await listRelativeFiles(serverDist, 'server'),
    ...await listRelativeFiles(canvasDist, 'canvas-dist'),
  ];
  const hasSchemaFiles = discoveredFiles.some(rel => /^schema\/.+\.schema\.json$/.test(rel));
  const hasServerSchemaFiles = discoveredFiles.some(rel => /^server\/schema\/.+\.schema\.json$/.test(rel));
  const requiredRelatives = Array.from(new Set([
    ...CORE_RUNTIME_FILES,
    ...(Array.isArray(manifest?.requiredFiles) ? manifest.requiredFiles : []),
    ...discoveredFiles,
  ]));

  const versionFile = path.join(runtime, 'version.json');
  const currentLink = path.join(runtime, 'current');
  /** @type {string | null} */
  let installedVersion = null;
  /** @type {string | null} */
  let installedSource = null;
  try {
    const versionData = JSON.parse(await readFile(versionFile, 'utf8'));
    installedVersion = typeof versionData?.version === 'string' ? versionData.version : null;
    installedSource = typeof versionData?.source === 'string' ? versionData.source : null;
  } catch (error) {
    if (!isExpectedErrorCode(error, MISSING_PATH_CODES)) {
      logPluginError('读取已安装 version.json 失败，将重新落盘', error);
    }
  }

  const currentStat = await ignoreExpectedError(() => lstat(currentLink), MISSING_PATH_CODES, null);
  const coreRelativeSet = new Set(CORE_RUNTIME_FILES);
  const extraRelatives = requiredRelatives.filter(rel => !coreRelativeSet.has(rel));
  const corePresent = hasSchemaFiles && hasServerSchemaFiles &&
    Boolean(currentStat?.isSymbolicLink()) &&
    (await Promise.all(CORE_RUNTIME_FILES.map(rel => existsNonEmptyReadable(path.join(runtime, rel))))).every(Boolean);
  const allPresent = corePresent &&
    (await Promise.all(extraRelatives.map(rel => existsNonEmptyReadable(path.join(runtime, rel))))).every(Boolean);
  if (!force) {
    const skipped = await checkSkipRuntimeDrop({
      pluginRoot,
      runtime,
      installedVersion,
      installedSource,
      targetVersion,
      source,
      currentStat,
      allPresent,
      corePresent,
    });
    if (skipped) return skipped;
  }

  await mkdir(runtime, { recursive: true });
  const releasesDir = path.join(runtime, 'releases');
  await mkdir(releasesDir, { recursive: true });

  const token = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const safeVer = String(targetVersion).replace(/[^a-zA-Z0-9._-]+/g, '_') || 'v0';
  const releaseName = `${safeVer}-${token}`;
  await stageRuntimeRelease({
    runtime,
    releasesDir,
    pluginRoot,
    mcpDist,
    serverDist,
    canvasDist,
    manifestPath,
    manifest,
    requiredRelatives,
    targetVersion,
    releaseName,
    token,
    source,
    commit,
  });

  const symlinkType = process.platform === 'win32' ? 'junction' : undefined;
  const tmpCurrent = path.join(runtime, `.current.tmp-${token}`);
  try {
    await symlink(path.join('releases', releaseName), tmpCurrent, symlinkType);
    await rename(tmpCurrent, currentLink);
  } catch (error) {
    await disposeQuietly(
      () => rm(tmpCurrent, { force: true }),
      (err) => logPluginError('清理临时 current 链接失败', err),
    );
    throw error;
  }

  for (const name of RUNTIME_ENTRYPOINTS) {
    const target = path.join('current', name);
    const linkType = process.platform === 'win32' && !name.includes('.') ? 'junction' : undefined;
    await atomicSymlink(target, path.join(runtime, name), linkType);
  }

  await cleanupRuntimeLeftovers(runtime, releaseName, { keepReleases, releaseMaxAgeMs, localReleaseMaxAgeMs });
  return { runtime, updated: true, version: targetVersion, release: releaseName };
}
