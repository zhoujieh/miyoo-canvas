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
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pidAlive } from '@miyoo/server/control';
import { runtimeDir } from '@miyoo/server/project-location';
import { RUNTIME_VERSION } from '@miyoo/server/version';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * Resolve plugin root across monorepo source (`packages/plugin/src`),
 * package build (`packages/plugin/dist`), and slim release (`worker/`).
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

const RUNTIME_ENTRYPOINTS = ['mcp-stdio.mjs', 'guide.md', 'schema', 'server', 'canvas-dist', 'version.json'];
const DEFAULT_KEEP_RELEASES = 3;
const DEFAULT_RELEASE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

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

async function existsNonEmptyReadable(targetPath) {
  try {
    await access(targetPath, constants.R_OK);
    const info = await stat(targetPath);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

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

async function listRelativeFiles(dir, prefix = '', exclude = new Set()) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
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

async function atomicSymlink(target, linkPath, type = undefined) {
  const dir = path.dirname(linkPath);
  const name = path.basename(linkPath);
  const tmpLink = path.join(dir, `.link.tmp-${name}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  const existing = await lstat(linkPath).catch(() => null);
  if (existing?.isSymbolicLink()) {
    const currentTarget = await readlink(linkPath).catch(() => null);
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
    await rm(tmpLink, { force: true }).catch(() => {});
    throw error;
  }
}

async function cleanupRuntimeLeftovers(runtime, activeReleaseName, {
  keepReleases = DEFAULT_KEEP_RELEASES,
  releaseMaxAgeMs = DEFAULT_RELEASE_MAX_AGE_MS,
} = {}) {
  const now = Date.now();
  const topEntries = await readdir(runtime, { withFileTypes: true }).catch(() => []);
  for (const entry of topEntries) {
    const ownerPid = parseTempRuntimeOwnerPid(entry.name);
    if (!ownerPid) continue;
    const full = path.join(runtime, entry.name);
    const info = await lstat(full).catch(() => null);
    if (!info) continue;
    if (!pidAlive(ownerPid) || now - info.mtimeMs > 5000) {
      await rm(full, { recursive: true, force: true }).catch(() => {});
    }
  }

  const releasesDir = path.join(runtime, 'releases');
  const activeTarget = await readlink(path.join(runtime, 'current')).catch(() => null);
  const activeFromLink = activeTarget ? path.basename(activeTarget) : activeReleaseName;
  const releases = await readdir(releasesDir, { withFileTypes: true }).catch(() => []);
  const releaseEntries = [];
  for (const entry of releases) {
    if (!entry.isDirectory()) continue;
    const full = path.join(releasesDir, entry.name);
    const info = await lstat(full).catch(() => null);
    if (!info) continue;
    releaseEntries.push({ name: entry.name, full, mtimeMs: info.mtimeMs });
  }
  releaseEntries.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  const recentNames = new Set(releaseEntries.slice(0, Math.max(0, keepReleases)).map(item => item.name));

  for (const item of releaseEntries) {
    if (item.name === activeReleaseName || item.name === activeFromLink) continue;
    if (recentNames.has(item.name)) continue;
    if (now - item.mtimeMs >= releaseMaxAgeMs) {
      await rm(item.full, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export async function ensureRuntimeDropped(pluginRoot = PLUGIN_ROOT, options = {}) {
  const runtime = runtimeDir();
  const mcpDist = path.join(pluginRoot, 'packages', 'mcp', 'dist');
  const serverDist = path.join(pluginRoot, 'packages', 'server', 'dist');
  const canvasDist = path.join(pluginRoot, 'packages', 'canvas', 'dist');
  const manifestPath = path.join(mcpDist, 'runtime-manifest.json');
  const manifest = await readFile(manifestPath, 'utf8').then(JSON.parse).catch(() => null);
  const targetVersion = options.version ?? manifest?.version ?? RUNTIME_VERSION;
  const force = options.force === true;
  const source = typeof options.source === 'string' && options.source.trim() ? options.source.trim() : null;
  const commit = typeof options.commit === 'string' && options.commit.trim() ? options.commit.trim() : null;
  const keepReleases = options.keepReleases ?? DEFAULT_KEEP_RELEASES;
  const releaseMaxAgeMs = options.releaseMaxAgeMs ?? DEFAULT_RELEASE_MAX_AGE_MS;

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
  let installedVersion = null;
  try {
    installedVersion = JSON.parse(await readFile(versionFile, 'utf8')).version;
  } catch { /* 需要首次或重新落盘。 */ }

  const currentStat = await lstat(currentLink).catch(() => null);
  const allPresent = hasSchemaFiles && hasServerSchemaFiles &&
    Boolean(currentStat?.isSymbolicLink()) &&
    (await Promise.all(requiredRelatives.map(rel => existsNonEmptyReadable(path.join(runtime, rel))))).every(Boolean);
  if (!force && installedVersion === targetVersion && allPresent) {
    return { runtime, updated: false, version: targetVersion };
  }

  await mkdir(runtime, { recursive: true });
  const releasesDir = path.join(runtime, 'releases');
  await mkdir(releasesDir, { recursive: true });

  const token = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const safeVer = String(targetVersion).replace(/[^a-zA-Z0-9._-]+/g, '_') || 'v0';
  const releaseName = `${safeVer}-${token}`;
  const stagingDir = path.join(runtime, `.staging-${token}`);
  const releaseDir = path.join(releasesDir, releaseName);

  try {
    await mkdir(stagingDir, { recursive: true });
    await Promise.all([
      copyFile(path.join(mcpDist, 'mcp-stdio.mjs'), path.join(stagingDir, 'mcp-stdio.mjs')),
      copyFile(path.join(mcpDist, 'guide.md'), path.join(stagingDir, 'guide.md')),
      ...(manifest ? [copyFile(manifestPath, path.join(stagingDir, 'runtime-manifest.json'))] : []),
      copyDirFiles(path.join(mcpDist, 'schema'), path.join(stagingDir, 'schema')),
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
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  const symlinkType = process.platform === 'win32' ? 'junction' : undefined;
  const tmpCurrent = path.join(runtime, `.current.tmp-${token}`);
  try {
    await symlink(path.join('releases', releaseName), tmpCurrent, symlinkType);
    await rename(tmpCurrent, currentLink);
  } catch (error) {
    await rm(tmpCurrent, { force: true }).catch(() => {});
    throw error;
  }

  for (const name of RUNTIME_ENTRYPOINTS) {
    const target = path.join('current', name);
    const linkType = process.platform === 'win32' && !name.includes('.') ? 'junction' : undefined;
    await atomicSymlink(target, path.join(runtime, name), linkType);
  }

  await cleanupRuntimeLeftovers(runtime, releaseName, { keepReleases, releaseMaxAgeMs });
  return { runtime, updated: true, version: targetVersion, release: releaseName };
}
