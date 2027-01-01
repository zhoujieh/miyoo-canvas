// @ts-check
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { formatErrorMessage, ignoreExpectedError, isExpectedErrorCode } from '@miyoo/schema/errors';
import {
  canvasOriginFor,
  cleanRecentProjects,
  DEFAULT_SERVER_PORT,
  ensureProjectServer,
  fetchServerStatus,
  isBuiltinExampleProject,
  localRequest,
  miyooHome,
  profileDirFor,
  projectIdFor,
  readRecentProjects,
  readServerLock,
  resolveProjectLocation,
} from '@miyoo/schema/host';
import { PLUGIN_VERSION as RUNTIME_VERSION } from './plugin-version.mjs';
import { logPluginError } from './plugin-log.mjs';
import { PLUGIN_ROOT } from './runtime-dropper.mjs';
import { formatStatusBarState } from './update-helper.mjs';

export const SERVER_PORT = DEFAULT_SERVER_PORT;
const MISSING_PATH_CODES = /** @type {const} */ (['ENOENT', 'ENOTDIR']);

/**
 * @typedef {{
 *   workspaceId: string,
 *   branch?: string,
 *   displayName?: string,
 *   path: string | null,
 * }} ActiveWorkspace
 */

/**
 * @param {string} projectRoot
 * @param {string | undefined} miyooHomeDir
 * @returns {Promise<string | null>}
 */
async function resolveProfileIfPresent(projectRoot, miyooHomeDir) {
  const projectId = projectIdFor(projectRoot);
  const profileDir = profileDirFor(projectId, miyooHomeDir);
  const entry = await ignoreExpectedError(
    () => lstat(path.join(profileDir, 'profile.json')),
    MISSING_PATH_CODES,
    null,
  );
  return entry?.isFile() ? profileDir : null;
}

/**
 * @param {string | null | undefined} candidateProfileDir
 * @param {string} projectRoot
 * @param {string | undefined} miyooHomeDir
 * @returns {Promise<string | null>}
 */
async function resolveEffectiveProfile(candidateProfileDir, projectRoot, miyooHomeDir) {
  if (candidateProfileDir) {
    const entry = await ignoreExpectedError(
      () => lstat(path.join(candidateProfileDir, 'profile.json')),
      MISSING_PATH_CODES,
      null,
    );
    if (entry?.isFile()) return candidateProfileDir;
  }
  return resolveProfileIfPresent(projectRoot, miyooHomeDir);
}

/**
 * @param {string} pluginRoot
 * @param {string | undefined} miyooHomeDir
 * @returns {Promise<{ projectDir: string, profileDir: string | null } | null>}
 */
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

/**
 * @param {string} projectRoot
 * @returns {Promise<boolean>}
 */
async function hasCanvasProject(projectRoot) {
  const entry = await ignoreExpectedError(
    () => lstat(path.join(projectRoot, 'canvas', 'canvas.json')),
    MISSING_PATH_CODES,
    null,
  );
  return Boolean(entry?.isFile());
}

/**
 * @param {any} orca
 * @returns {Promise<ActiveWorkspace | null>}
 */
export async function readActiveWorkspace(orca) {
  if (typeof orca?.host?.call !== 'function') return null;
  try {
    const ctx = await orca.host.call('workspace.readContext', {});
    if (!ctx?.workspaceId) return null;
    const listed = await orca.host.call('workspace.list', {}).catch((/** @type {unknown} */ error) => {
      logPluginError('读取工作区列表失败', error);
      return null;
    });
    const match = Array.isArray(listed?.workspaces)
      ? listed.workspaces.find((/** @type {any} */ ws) => ws.id === ctx.workspaceId)
      : undefined;
    return {
      workspaceId: ctx.workspaceId,
      branch: ctx.branch,
      displayName: ctx.displayName,
      path: match && (!match.hostId || match.hostId === 'local') ? match.path : null,
    };
  } catch (error) {
    logPluginError('读取当前工作区上下文失败', error);
    return null;
  }
}

/**
 * @param {any} orca
 * @param {string} pluginRoot
 * @param {number} [port]
 * @param {string | undefined} [miyooHomeDir]
 * @returns {Promise<{ projectDir: string, profileDir: string | null, workspace: ActiveWorkspace | null, isExample: boolean } | null>}
 */
export async function resolveInitialTarget(orca, pluginRoot, port = SERVER_PORT, miyooHomeDir = undefined) {
  try {
    await cleanRecentProjects({ miyooHomeDir, pluginRoot });
  } catch (error) {
    const message = `清理项目登记表失败，已跳过继续启动: ${formatErrorMessage(error)}`;
    orca?.log?.(message);
    console.warn(`[miyoo-worker] ${message}`);
  }
  const origin = canvasOriginFor(port);
  const ws = await readActiveWorkspace(orca);
  if (ws?.path) {
    const location = await resolveProjectLocation(ws.path).catch((/** @type {unknown} */ error) => {
      if (!isExpectedErrorCode(error, MISSING_PATH_CODES)) {
        logPluginError('解析工作区项目路径失败', error);
      }
      return null;
    });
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
 * @param {{
 *   orca?: any,
 *   pluginRoot?: string,
 *   port?: number,
 *   serverScript?: string,
 *   canvasDist?: string,
 *   expectedVersion?: string,
 *   extraEnv?: Record<string, string>,
 *   getUpdateState?: (() => { latestVersion?: string | null, hasUpdate?: boolean }) | null,
 * }} [options]
 * @returns {{
 *   port: number,
 *   origin: string,
 *   ensureServerRunning: () => Promise<Record<string, unknown>>,
 *   checkAndRestartIfNeeded: () => Promise<Record<string, unknown>>,
 *   refreshStatusBar: () => Promise<Record<string, unknown> | null>,
 * }}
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
  const scopedHome = extraEnv.MIYOO_HOME ? path.resolve(extraEnv.MIYOO_HOME) : miyooHome(undefined);
  const scopedEnv = { MIYOO_HOME: scopedHome, ...extraEnv };

  async function ensureServerRunning() {
    const target = await resolveInitialTarget(orca, pluginRoot, port, scopedHome);
    if (!target) return { action: 'skipped', origin, status: await fetchServerStatus(origin) };
    return ensureProjectServer({
      projectDir: target.projectDir,
      profileDir: target.profileDir,
      slug: undefined,
      title: undefined,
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
        orca.log?.(`statusBar.update failed: ${formatErrorMessage(error)}`);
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

/**
 * 在线通过本地画布服务获取完整多端体检，服务离线时返回轻量离线提示结构。
 * @param {{ origin: string, port: number, online: boolean, projectDir: string | null }} params
 * @returns {Promise<Record<string, unknown>>}
 */
export async function fetchEnvironmentReport({ origin, port, online, projectDir }) {
  if (online) {
    const lock = await readServerLock(port);
    const query = projectDir ? `?projectDir=${encodeURIComponent(projectDir)}` : '';
    const res = await localRequest(origin, `/api/environment${query}`, {
      headers: lock?.token ? { 'X-Miyoo-Control-Token': String(lock.token) } : {},
      timeoutMs: 8000,
    });
    if (res?.status === 200 && res.json?.surfaces) return res.json;
  }
  return {
    ok: true,
    offline: true,
    checkedAt: Date.now(),
    projectName: projectDir ? path.basename(projectDir) : null,
    surfaces: {
      web: { status: 'missing', summary: '本地画布服务未启动，请先启动画布服务后重新体检' },
      miniapp: { status: 'missing', summary: '等待本地画布服务启动后在线体检' },
      ios: { status: 'missing', summary: '等待本地画布服务启动后在线体检' },
      android: { status: 'missing', summary: '等待本地画布服务启动后在线体检' },
      harmony: { status: 'missing', summary: '等待本地画布服务启动后在线体检' },
    },
    autoActions: [],
    consentActions: [],
    manualGuides: [
      {
        title: '启动本地画布服务以执行完整多端体检',
        why: '插件侧已剥离离线子进程探测，完整环境体检由本机画布服务统一执行',
        steps: ['在插件面板点击「打开画布」或「重启服务」启动本地画布服务', '服务就绪后再点击「重新体检」'],
      },
    ],
    redLines: [],
  };
}
