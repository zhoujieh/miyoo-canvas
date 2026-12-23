import { spawn } from 'node:child_process';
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
import {
  canvasOriginFor,
  cleanRecentProjects,
  ensureProjectServer,
  fetchServerStatus,
  findSystemNode,
  isBuiltinExampleProject,
  pidAlive,
  readRecentProjects,
  readServerLock,
  recordRecentProject,
  samePath,
} from '@miyoo/server/control';
import { DEFAULT_SERVER_PORT, miyooHome, profileDirFor, projectIdFor, resolveProjectLocation, runtimeDir } from '@miyoo/server/project-location';
import { resolveSafeCwd } from '@miyoo/server/runtime-utils';
import { RUNTIME_VERSION } from '@miyoo/server/version';
import {
  checkRemoteLatestVersion,
  DEFAULT_PLUGIN_KEY,
  formatStatusBarState,
  normalizeUpdateReceipt,
  parseOrcaPluginList,
  REMOTE_CHECK_INTERVAL_MS,
  resolveUpdatePrecheck,
} from './update-helper.mjs';
import { categorizeReleaseNotes, loadPluginChangelog } from './changelog-helper.mjs';
import { ensureServerForOpen, extractCliError, openSystemUrl, runExec } from './canvas-open-helper.mjs';
import { writeClipboardText } from './clipboard-helper.mjs';

export { runExec };

export const SERVER_PORT = DEFAULT_SERVER_PORT;
const CANVAS_ORIGIN = canvasOriginFor(SERVER_PORT);
const ORCA_FALLBACK = '/Applications/Orca.app/Contents/Resources/bin/orca';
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

const PLUGIN_ROOT = resolvePluginRoot(HERE);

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
  if (installedVersion === targetVersion && allPresent) {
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
    await writeFile(
      path.join(stagingDir, 'version.json'),
      JSON.stringify({ version: targetVersion, release: releaseName, pluginRoot: path.resolve(pluginRoot) }, null, 2) + '\n',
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

async function resolveProfileIfPresent(projectRoot, miyooHomeDir) {
  const projectId = projectIdFor(projectRoot);
  const profileDir = profileDirFor(projectId, miyooHomeDir);
  const entry = await lstat(path.join(profileDir, 'profile.json')).catch(() => null);
  return entry?.isFile() ? profileDir : null;
}

async function resolveEffectiveProfile(candidateProfileDir, projectRoot, miyooHomeDir) {
  if (candidateProfileDir) {
    const entry = await lstat(path.join(candidateProfileDir, 'profile.json')).catch(() => null);
    if (entry?.isFile()) return candidateProfileDir;
  }
  return resolveProfileIfPresent(projectRoot, miyooHomeDir);
}

async function resolveRecentRealProject(pluginRoot, miyooHomeDir) {
  const recent = await readRecentProjects({ miyooHomeDir });
  for (const item of recent.projects) {
    if (!item?.projectDir) continue;
    if (await isBuiltinExampleProject(item.projectDir, { pluginRoot })) continue;
    if (!(await hasCanvasProject(item.projectDir))) continue;
    return {
      projectDir: item.projectDir,
      profileDir: await resolveEffectiveProfile(item.profileDir, item.projectDir, miyooHomeDir),
    };
  }
  return null;
}

async function hasCanvasProject(projectRoot) {
  const entry = await lstat(path.join(projectRoot, 'canvas', 'canvas.json')).catch(() => null);
  return Boolean(entry?.isFile());
}

async function readActiveWorkspace(orca) {
  try {
    const ctx = await orca.host.call('workspace.readContext', {});
    if (!ctx?.workspaceId) return null;
    const listed = await orca.host.call('workspace.list', {}).catch(() => null);
    const match = listed?.workspaces?.find(ws => ws.id === ctx.workspaceId);
    return {
      workspaceId: ctx.workspaceId,
      branch: ctx.branch,
      displayName: ctx.displayName,
      path: match && (!match.hostId || match.hostId === 'local') ? match.path : null,
    };
  } catch {
    return null;
  }
}

export async function resolveInitialTarget(orca, pluginRoot, port = SERVER_PORT, miyooHomeDir) {
  try {
    await cleanRecentProjects({ miyooHomeDir, pluginRoot });
  } catch (error) {
    const message = `清理项目登记表失败，已跳过继续启动: ${error?.message ?? error}`;
    orca?.log?.(message);
    console.warn(`[miyoo-worker] ${message}`);
  }
  const origin = canvasOriginFor(port);
  const ws = await readActiveWorkspace(orca);
  if (ws?.path) {
    const location = await resolveProjectLocation(ws.path).catch(() => null);
    if (location?.root && await hasCanvasProject(location.root)) {
      return {
        projectDir: location.root,
        profileDir: await resolveProfileIfPresent(location.root, miyooHomeDir),
        workspace: ws,
        isExample: await isBuiltinExampleProject(location.root, { pluginRoot }),
      };
    }
  }

  const running = await fetchServerStatus(origin);
  if (running?.ok && running.projectDir && await hasCanvasProject(running.projectDir)) {
    if (!(await isBuiltinExampleProject(running.projectDir, { pluginRoot }))) {
      return {
        projectDir: running.projectDir,
        profileDir: await resolveEffectiveProfile(running.profileDir, running.projectDir, miyooHomeDir),
        workspace: ws,
        isExample: false,
      };
    }
  }

  const lock = await readServerLock(port, miyooHomeDir);
  if (lock?.projectDir && await hasCanvasProject(lock.projectDir)) {
    if (!(await isBuiltinExampleProject(lock.projectDir, { pluginRoot }))) {
      return {
        projectDir: lock.projectDir,
        profileDir: await resolveEffectiveProfile(lock.profileDir, lock.projectDir, miyooHomeDir),
        workspace: ws,
        isExample: false,
      };
    }
  }

  const recent = await resolveRecentRealProject(pluginRoot, miyooHomeDir);
  if (recent) {
    return {
      projectDir: recent.projectDir,
      profileDir: recent.profileDir,
      workspace: ws,
      isExample: false,
    };
  }

  for (const fallback of [
    path.join(pluginRoot, 'assets', 'starter-project'),
    path.join(pluginRoot, 'packages', 'server', 'test', 'fixtures', 'schema-v0'),
    path.join(pluginRoot, 'examples', 'schema-v0'),
  ]) {
    if (await hasCanvasProject(fallback)) {
      return { projectDir: fallback, profileDir: null, workspace: ws, isExample: true };
    }
  }

  if (running?.ok && running.projectDir && await hasCanvasProject(running.projectDir)) {
    return {
      projectDir: running.projectDir,
      profileDir: await resolveEffectiveProfile(running.profileDir, running.projectDir, miyooHomeDir),
      workspace: ws,
      isExample: true,
    };
  }

  if (lock?.projectDir && await hasCanvasProject(lock.projectDir)) {
    return {
      projectDir: lock.projectDir,
      profileDir: await resolveEffectiveProfile(lock.profileDir, lock.projectDir, miyooHomeDir),
      workspace: ws,
      isExample: true,
    };
  }

  return null;
}

/**
 * 为插件侧创建限定在单一 MIYOO_HOME 与单一端口（默认 47631）的服务控制器。
 */
export function createServerController({
  orca = null,
  pluginRoot = PLUGIN_ROOT,
  port = SERVER_PORT,
  serverScript,
  canvasDist,
  expectedVersion = RUNTIME_VERSION,
  extraEnv = {},
  getUpdateState = null,
} = {}) {
  const origin = canvasOriginFor(port);
  const scopedHome = extraEnv.MIYOO_HOME ? path.resolve(extraEnv.MIYOO_HOME) : miyooHome();
  const scopedEnv = { MIYOO_HOME: scopedHome, ...extraEnv };

  async function ensureServerRunning() {
    const target = await resolveInitialTarget(orca, pluginRoot, port, scopedHome);
    if (!target) return { action: 'skipped', origin, status: await fetchServerStatus(origin) };
    return ensureProjectServer({
      projectDir: target.projectDir,
      profileDir: target.profileDir,
      port,
      serverScript,
      canvasDist,
      expectedVersion,
      extraEnv: scopedEnv,
      trackRecent: !target.isExample,
      pluginRoot,
    });
  }

  async function checkAndRestartIfNeeded() {
    const current = await fetchServerStatus(origin);
    if (!current?.ok || current.port !== port || current.version !== expectedVersion || !Array.isArray(current.projects)) {
      return ensureServerRunning();
    }
    return { action: 'running', status: current, origin };
  }

  async function refreshStatusBar() {
    const status = await fetchServerStatus(origin);
    const count = Array.isArray(status?.projects) ? status.projects.length : 0;
    const label = count > 1
      ? `${count} 个项目`
      : (status?.projectDir ? path.basename(status.projectDir) : 'idle');
    const updateState = typeof getUpdateState === 'function' ? getUpdateState() : null;
    const bar = formatStatusBarState({
      status,
      port,
      label,
      currentVersion: expectedVersion,
      latestVersion: updateState?.latestVersion ?? null,
      hasUpdate: Boolean(updateState?.hasUpdate),
    });
    if (orca?.host?.call) {
      try {
        await orca.host.call('statusBar.update', bar);
      } catch (error) {
        orca.log?.(`statusBar.update failed: ${error?.message ?? error}`);
      }
    }
    return status;
  }

  return {
    port,
    origin,
    ensureServerRunning,
    checkAndRestartIfNeeded,
    refreshStatusBar,
  };
}

const activeTimers = new Set();

export async function runOrcaCli(args, opts = {}) {
  const cliOpts = { maxOutputBytes: null, maxBuffer: 2 * 1024 * 1024, ...opts };
  const attempts = [];
  for (const cmd of ['orca', ORCA_FALLBACK]) {
    const result = await runExec(cmd, args, cliOpts);
    attempts.push(result);
    if (result.ok || result.code !== 'ENOENT') {
      return { ...result, attempts };
    }
  }
  const last = attempts[attempts.length - 1] ?? { ok: false, code: 'ENOENT', stdout: '', stderr: 'orca not found' };
  return { ...last, attempts };
}

async function resolveInstalledPluginInfo(preferredKey = process.env.ORCA_PLUGIN_KEY?.trim() || null) {
  const res = await runOrcaCli(['plugin', 'list', '--json']);
  if (!res.ok) return null;
  return parseOrcaPluginList(res.stdout, { preferredKey });
}

async function resolvePluginKey() {
  const fromEnv = process.env.ORCA_PLUGIN_KEY?.trim();
  if (fromEnv) {
    const info = await resolveInstalledPluginInfo(fromEnv);
    return { pluginKey: fromEnv, fromEnv: true, info };
  }
  const info = await resolveInstalledPluginInfo(null);
  if (info?.pluginKey) {
    return { pluginKey: info.pluginKey, fromEnv: false, info };
  }
  return { pluginKey: DEFAULT_PLUGIN_KEY, fromEnv: false, info: null };
}

async function readUpdateReceipt(receiptPath, { currentVersion = RUNTIME_VERSION, hasUpdate = false } = {}) {
  try {
    const raw = await readFile(receiptPath, 'utf8');
    const data = JSON.parse(raw);
    return normalizeUpdateReceipt(data, { currentVersion, hasUpdate });
  } catch {
    return null;
  }
}

export default async function activate(orca) {
  const runtimeInfo = await ensureRuntimeDropped(PLUGIN_ROOT);
  const serverScript = path.join(runtimeInfo.runtime, 'server', 'server.mjs');
  const canvasDist = path.join(runtimeInfo.runtime, 'canvas-dist');
  const changelogData = await loadPluginChangelog(PLUGIN_ROOT, RUNTIME_VERSION);

  const remoteState = {
    checking: false,
    checkedAt: null,
    latestVersion: null,
    latestTag: null,
    notes: '',
    releaseUrl: null,
    source: null,
    hasUpdate: false,
    error: null,
  };
  let remoteCheckPromise = null;
  let updateInFlight = false;
  let pluginInfoCache = null;
  const receiptPath = path.join(miyooHome(), 'plugin-update-receipt.json');

  const controller = createServerController({
    orca,
    pluginRoot: PLUGIN_ROOT,
    port: SERVER_PORT,
    serverScript,
    canvasDist,
    expectedVersion: runtimeInfo.version,
    getUpdateState: () => remoteState,
  });

  async function buildPanelState(statusOverride = null) {
    const status = statusOverride ?? await fetchServerStatus(CANVAS_ORIGIN);
    if (!pluginInfoCache) {
      pluginInfoCache = await resolveInstalledPluginInfo().catch(() => null);
    }
    const receipt = await readUpdateReceipt(receiptPath, {
      currentVersion: RUNTIME_VERSION,
      hasUpdate: Boolean(remoteState.hasUpdate),
    });
    const activeUpdating = updateInFlight || receipt?.status === 'running';
    return {
      currentVersion: RUNTIME_VERSION,
      pluginKey: process.env.ORCA_PLUGIN_KEY?.trim() || pluginInfoCache?.pluginKey || DEFAULT_PLUGIN_KEY,
      isDev: Boolean(pluginInfoCache?.isDev),
      server: {
        ok: Boolean(status?.ok),
        port: SERVER_PORT,
        origin: CANVAS_ORIGIN,
        version: status?.version ?? null,
        projectDir: status?.projectDir ?? null,
        projectName: status?.projectDir ? path.basename(status.projectDir) : null,
        projects: Array.isArray(status?.projects) ? status.projects : [],
      },
      remote: { ...remoteState },
      updating: activeUpdating,
      receipt,
      changelog: {
        current: changelogData.current,
        history: changelogData.history,
        remote: remoteState.notes ? categorizeReleaseNotes(remoteState.notes) : null,
      },
    };
  }

  async function notifyPanelState(statusOverride = null) {
    if (!orca?.panels?.post) return;
    try {
      const payload = await buildPanelState(statusOverride);
      await orca.panels.post('miyoo.stateChanged', payload);
    } catch (error) {
      orca.log?.(`panels.post failed: ${error?.message ?? error}`);
    }
  }

  async function refreshRemoteVersion() {
    if (remoteCheckPromise) return remoteCheckPromise;
    remoteCheckPromise = (async () => {
      remoteState.checking = true;
      await notifyPanelState();
      try {
        const res = await checkRemoteLatestVersion({
          currentVersion: RUNTIME_VERSION,
          execImpl: (cmd, args, opts) => runExec(cmd, args, { maxOutputBytes: null, ...opts }),
        });
        remoteState.checkedAt = res.checkedAt ?? Date.now();
        if (res.ok) {
          remoteState.latestVersion = res.version;
          remoteState.latestTag = res.tag;
          remoteState.notes = res.notes ?? '';
          remoteState.releaseUrl = res.url ?? null;
          remoteState.source = res.source ?? null;
          remoteState.hasUpdate = Boolean(res.hasUpdate);
          remoteState.error = null;
        } else {
          remoteState.error = res.error ?? 'check_failed';
        }
      } catch (error) {
        remoteState.error = error?.message ?? String(error);
      } finally {
        remoteState.checking = false;
        remoteCheckPromise = null;
      }
      const status = await controller.refreshStatusBar();
      await notifyPanelState(status);
      return { ...remoteState };
    })();
    return remoteCheckPromise;
  }

  try {
    await controller.ensureServerRunning();
  } catch (error) {
    orca.log(`initial server start failed: ${error?.message ?? error}`);
  }
  await controller.refreshStatusBar();

  const heartbeat = setInterval(async () => {
    try {
      await controller.checkAndRestartIfNeeded();
      await controller.refreshStatusBar();
    } catch (error) {
      orca.log(`heartbeat error: ${error?.message ?? error}`);
    }
  }, 60000);
  heartbeat.unref?.();
  activeTimers.add(heartbeat);

  const initialRemoteTimer = setTimeout(() => {
    void refreshRemoteVersion();
  }, 0);
  initialRemoteTimer.unref?.();
  activeTimers.add(initialRemoteTimer);

  const remoteCheckTimer = setInterval(() => {
    void refreshRemoteVersion();
  }, REMOTE_CHECK_INTERVAL_MS);
  remoteCheckTimer.unref?.();
  activeTimers.add(remoteCheckTimer);

  orca.commands.register('miyoo.canvas.openPanel', async () => {
    const resolved = await resolvePluginKey();
    let res = await runOrcaCli(['plugin', 'open', resolved.pluginKey, '--panel', 'miyoo-status', '--json']);
    if (!res.ok && resolved.fromEnv) {
      const info = await resolveInstalledPluginInfo();
      if (info?.pluginKey && info.pluginKey !== resolved.pluginKey) {
        res = await runOrcaCli(['plugin', 'open', info.pluginKey, '--panel', 'miyoo-status', '--json']);
      }
    }
    return JSON.stringify({ ok: Boolean(res.ok), pluginKey: resolved.pluginKey, attempts: res.attempts }, null, 2);
  });

  orca.commands.register('miyoo.canvas.status', async () => {
    const [status, workspace] = await Promise.all([controller.refreshStatusBar(), readActiveWorkspace(orca)]);
    return JSON.stringify({
      ok: Boolean(status?.ok),
      runtimeVersion: RUNTIME_VERSION,
      runtimeDir: runtimeInfo.runtime,
      server: status,
      workspace,
      remote: { ...remoteState },
    }, null, 2);
  });

  async function resolveOpenUrl(workspace) {
    const status = await fetchServerStatus(CANVAS_ORIGIN);
    if (workspace?.path && Array.isArray(status?.projects)) {
      const location = await resolveProjectLocation(workspace.path).catch(() => null);
      if (location?.root) {
        for (const item of status.projects) {
          if (item?.slug && item?.projectDir && await samePath(item.projectDir, location.root)) {
            return `${CANVAS_ORIGIN}/${item.slug}/`;
          }
        }
      }
    }
    return CANVAS_ORIGIN + '/';
  }

  async function openCanvasInOrcaTab() {
    const prep = await ensureServerForOpen({ origin: CANVAS_ORIGIN, fetchStatus: fetchServerStatus, controller });
    if (!prep.ok) {
      return { ok: false, error: prep.error, origin: CANVAS_ORIGIN };
    }
    const workspace = await readActiveWorkspace(orca);
    const targetUrl = await resolveOpenUrl(workspace);
    const selector = workspace?.workspaceId || 'active';
    const res = await runOrcaCli(['tab', 'create', '--url', targetUrl, '--worktree', selector, '--focus', '--json']);
    if (!res.ok) {
      return {
        ok: false,
        error: extractCliError(res, '在 Orca 中打开画布标签页失败。'),
        origin: CANVAS_ORIGIN,
        url: targetUrl,
        workspace,
        attempts: res.attempts,
      };
    }
    return { ok: true, origin: CANVAS_ORIGIN, url: targetUrl, workspace, attempts: res.attempts };
  }

  async function openCanvasInSystemBrowser() {
    const prep = await ensureServerForOpen({ origin: CANVAS_ORIGIN, fetchStatus: fetchServerStatus, controller });
    if (!prep.ok) {
      return { ok: false, error: prep.error, origin: CANVAS_ORIGIN };
    }
    const workspace = await readActiveWorkspace(orca);
    const targetUrl = await resolveOpenUrl(workspace);
    const result = await openSystemUrl(targetUrl);
    if (!result?.ok) {
      return {
        ok: false,
        error: extractCliError(result, '无法唤起系统浏览器打开画布。'),
        origin: CANVAS_ORIGIN,
        url: targetUrl,
        result,
      };
    }
    return { ok: true, origin: CANVAS_ORIGIN, url: targetUrl, result };
  }

  orca.commands.register('miyoo.canvas.openOrcaTab', async () => {
    const res = await openCanvasInOrcaTab();
    return JSON.stringify(res, null, 2);
  });

  orca.commands.register('miyoo.canvas.openSystem', async () => {
    const res = await openCanvasInSystemBrowser();
    return JSON.stringify(res, null, 2);
  });

  if (orca?.panels?.handle) {
    orca.panels.handle('miyoo.getState', async () => buildPanelState());

    orca.panels.handle('miyoo.checkUpdate', async () => {
      await refreshRemoteVersion();
      return buildPanelState();
    });

    orca.panels.handle('miyoo.ensureServer', async () => {
      const started = await controller.ensureServerRunning();
      const status = await controller.refreshStatusBar();
      if (started?.action === 'skipped' || !status?.ok) {
        return { ok: false, error: '无法启动本地画布服务：未找到可用的画布项目或内置启动示例。', state: await buildPanelState(status) };
      }
      return { ok: true, state: await buildPanelState(status) };
    });

    orca.panels.handle('miyoo.openOrcaTab', async () => openCanvasInOrcaTab());
    orca.panels.handle('miyoo.openSystem', async () => openCanvasInSystemBrowser());
    orca.panels.handle('miyoo.copyText', async (input) => {
      const text = typeof input?.text === 'string' ? input.text : '';
      return writeClipboardText(text);
    });

    orca.panels.handle('miyoo.runUpdate', async (input) => {
      if (updateInFlight) {
        return { ok: false, status: 'in_progress', message: '正在更新中，请勿重复操作。' };
      }
      const existingReceipt = await readUpdateReceipt(receiptPath, {
        currentVersion: RUNTIME_VERSION,
        hasUpdate: Boolean(remoteState.hasUpdate),
      });
      if (existingReceipt?.status === 'running') {
        return { ok: false, status: 'in_progress', message: '后台更新任务正在运行中，请稍候。', receipt: existingReceipt };
      }

      const resolved = await resolvePluginKey();
      const info = resolved.info ?? await resolveInstalledPluginInfo();
      pluginInfoCache = info ?? pluginInfoCache;
      const targetVersion = typeof input?.targetVersion === 'string' && input.targetVersion
        ? input.targetVersion
        : (remoteState.latestVersion ?? null);
      const blocked = resolveUpdatePrecheck({
        pluginKey: resolved.pluginKey,
        isDev: Boolean(info?.isDev),
        fromVersion: RUNTIME_VERSION,
        targetVersion,
      });
      if (blocked) return blocked;

      updateInFlight = true;
      const initialReceipt = {
        status: 'running',
        pluginKey: resolved.pluginKey,
        fromVersion: RUNTIME_VERSION,
        targetVersion,
        startedAt: Date.now(),
      };
      await mkdir(path.dirname(receiptPath), { recursive: true });
      await writeFile(receiptPath, JSON.stringify(initialReceipt, null, 2) + '\n', 'utf8');
      await notifyPanelState();

      try {
        const launch = buildUpdateRunnerLaunch({
          pluginKey: resolved.pluginKey,
          receiptPath,
          fromVersion: RUNTIME_VERSION,
          targetVersion,
        });
        const child = spawn(launch.cmd, launch.args, launch.spawnOpts);
        child.unref();

        // 等待脱离进程落盘结果（如遇自更新重启 Worker，旧进程会退出而脱离进程继续完成并写入回执）
        const deadline = Date.now() + 20000;
        while (Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 250));
          const current = await readUpdateReceipt(receiptPath, {
            currentVersion: RUNTIME_VERSION,
            hasUpdate: Boolean(remoteState.hasUpdate),
          });
          if (current && current.status !== 'running') {
            return current;
          }
        }
        return await readUpdateReceipt(receiptPath, {
          currentVersion: RUNTIME_VERSION,
          hasUpdate: Boolean(remoteState.hasUpdate),
        }) ?? initialReceipt;
      } finally {
        updateInFlight = false;
        await notifyPanelState();
      }
    });
  }
}

export function buildUpdateRunnerLaunch({
  findNode = findSystemNode,
  baseEnv = process.env,
  runnerScript = path.join(HERE, 'update-runner.mjs'),
  pluginKey,
  receiptPath,
  fromVersion = RUNTIME_VERSION,
  targetVersion = null,
  preferredCwd,
} = {}) {
  const node = findNode();
  const env = { ...baseEnv, ...node.env };
  if (!node.env?.ELECTRON_RUN_AS_NODE) delete env.ELECTRON_RUN_AS_NODE;
  const args = [
    runnerScript,
    '--plugin-key', pluginKey,
    '--receipt', receiptPath,
    '--from', fromVersion,
  ];
  if (targetVersion) {
    args.push('--target', targetVersion);
  }
  const safeCwd = resolveSafeCwd(preferredCwd);
  return {
    cmd: node.cmd,
    args,
    spawnOpts: {
      detached: true,
      stdio: 'ignore',
      env,
      ...(safeCwd ? { cwd: safeCwd } : {}),
    },
  };
}

export async function deactivate() {
  for (const timer of activeTimers) {
    clearInterval(timer);
    clearTimeout(timer);
  }
  activeTimers.clear();
}
