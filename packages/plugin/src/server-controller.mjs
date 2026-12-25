import { lstat } from 'node:fs/promises';
import path from 'node:path';
import {
  canvasOriginFor,
  cleanRecentProjects,
  ensureProjectServer,
  fetchServerStatus,
  isBuiltinExampleProject,
  readRecentProjects,
  readServerLock,
} from '@miyoo/server/control';
import { DEFAULT_SERVER_PORT, miyooHome, profileDirFor, projectIdFor, resolveProjectLocation } from '@miyoo/server/project-location';
import { RUNTIME_VERSION } from '@miyoo/server/version';
import { PLUGIN_ROOT } from './runtime-dropper.mjs';
import { formatStatusBarState } from './update-helper.mjs';

export const SERVER_PORT = DEFAULT_SERVER_PORT;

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

export async function readActiveWorkspace(orca) {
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
