import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, copyFile, lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureProjectServer, fetchServerStatus, readServerLock } from '../packages/server/control.mjs';
import { profileDirFor, projectIdFor, resolveProjectLocation, runtimeDir } from '../packages/server/project-location.mjs';
import { RUNTIME_VERSION } from '../packages/server/version.mjs';

const SERVER_PORT = 47631;
const CANVAS_ORIGIN = `http://canvas.localhost:${SERVER_PORT}`;
const ORCA_FALLBACK = '/Applications/Orca.app/Contents/Resources/bin/orca';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');

function runExec(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 15000, ...opts }, (err, stdout, stderr) => {
      resolve({
        cmd,
        args,
        ok: !err,
        code: err?.code ?? 0,
        stdout: String(stdout).slice(0, 2000),
        stderr: String(stderr).slice(0, 2000),
      });
    });
  });
}

async function existsReadable(targetPath) {
  try {
    await access(targetPath, constants.R_OK);
    return true;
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

export async function ensureRuntimeDropped(pluginRoot = PLUGIN_ROOT) {
  const runtime = runtimeDir();
  const versionFile = path.join(runtime, 'version.json');
  const required = [
    path.join(runtime, 'mcp-stdio.mjs'),
    path.join(runtime, 'guide.md'),
    path.join(runtime, 'server', 'server.mjs'),
    path.join(runtime, 'server', 'bridge.js'),
    path.join(runtime, 'canvas-dist', 'index.html'),
  ];

  let installedVersion = null;
  try {
    installedVersion = JSON.parse(await readFile(versionFile, 'utf8')).version;
  } catch { /* 需要首次或重新落盘。 */ }

  const allPresent = (await Promise.all(required.map(existsReadable))).every(Boolean);
  if (installedVersion === RUNTIME_VERSION && allPresent) {
    return { runtime, updated: false, version: RUNTIME_VERSION };
  }

  const mcpDist = path.join(pluginRoot, 'packages', 'mcp', 'dist');
  const serverDist = path.join(pluginRoot, 'packages', 'server', 'dist');
  const canvasDist = path.join(pluginRoot, 'packages', 'canvas', 'dist');

  await mkdir(runtime, { recursive: true });
  await Promise.all([
    rm(path.join(runtime, 'schema'), { recursive: true, force: true }),
    rm(path.join(runtime, 'server'), { recursive: true, force: true }),
    rm(path.join(runtime, 'canvas-dist'), { recursive: true, force: true }),
  ]);

  await Promise.all([
    copyFile(path.join(mcpDist, 'mcp-stdio.mjs'), path.join(runtime, 'mcp-stdio.mjs')),
    copyFile(path.join(mcpDist, 'guide.md'), path.join(runtime, 'guide.md')),
    copyDirFiles(path.join(mcpDist, 'schema'), path.join(runtime, 'schema')),
    copyDirFiles(serverDist, path.join(runtime, 'server')),
    copyDirFiles(canvasDist, path.join(runtime, 'canvas-dist')),
  ]);

  await writeFile(versionFile, JSON.stringify({ version: RUNTIME_VERSION }, null, 2) + '\n', 'utf8');
  return { runtime, updated: true, version: RUNTIME_VERSION };
}

async function resolveProfileIfPresent(projectRoot) {
  const projectId = projectIdFor(projectRoot);
  const profileDir = profileDirFor(projectId);
  const entry = await lstat(path.join(profileDir, 'profile.json')).catch(() => null);
  return entry?.isFile() ? profileDir : null;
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

async function resolveInitialTarget(orca, pluginRoot) {
  const ws = await readActiveWorkspace(orca);
  if (ws?.path) {
    const location = await resolveProjectLocation(ws.path).catch(() => null);
    if (location?.root && await hasCanvasProject(location.root)) {
      return {
        projectDir: location.root,
        profileDir: await resolveProfileIfPresent(location.root),
        workspace: ws,
      };
    }
  }

  const running = await fetchServerStatus(CANVAS_ORIGIN);
  if (running?.ok && running.projectDir && await hasCanvasProject(running.projectDir)) {
    return {
      projectDir: running.projectDir,
      profileDir: running.profileDir ?? await resolveProfileIfPresent(running.projectDir),
      workspace: ws,
    };
  }

  const lock = await readServerLock();
  if (lock?.projectDir && await hasCanvasProject(lock.projectDir)) {
    return {
      projectDir: lock.projectDir,
      profileDir: lock.profileDir ?? await resolveProfileIfPresent(lock.projectDir),
      workspace: ws,
    };
  }

  const fallback = path.join(pluginRoot, 'examples', 'schema-v0');
  if (await hasCanvasProject(fallback)) {
    return { projectDir: fallback, profileDir: null, workspace: ws };
  }
  return null;
}

function openSystemUrl(url) {
  if (process.platform === 'darwin') return runExec('open', [url]);
  if (process.platform === 'win32') return runExec('cmd.exe', ['/d', '/c', 'start', '""', url], { windowsVerbatimArguments: true });
  return runExec('xdg-open', [url]);
}

export default async function activate(orca) {
  const runtimeInfo = await ensureRuntimeDropped(PLUGIN_ROOT);
  const serverScript = path.join(runtimeInfo.runtime, 'server', 'server.mjs');
  const canvasDist = path.join(runtimeInfo.runtime, 'canvas-dist');

  async function ensureServerRunning() {
    const target = await resolveInitialTarget(orca, PLUGIN_ROOT);
    if (!target) return { action: 'skipped', origin: CANVAS_ORIGIN, status: await fetchServerStatus(CANVAS_ORIGIN) };
    return ensureProjectServer({
      projectDir: target.projectDir,
      profileDir: target.profileDir,
      port: SERVER_PORT,
      serverScript,
      canvasDist,
    });
  }

  async function refreshStatusBar() {
    const status = await fetchServerStatus(CANVAS_ORIGIN);
    const label = status?.projectDir ? path.basename(status.projectDir) : 'idle';
    const text = status?.ok ? 'MiYoo ●' : 'MiYoo ○';
    const tooltip = status?.ok
      ? `MiYoo Canvas ${CANVAS_ORIGIN} (${label}, v${status.version})`
      : `MiYoo Canvas 未运行 (端口 ${SERVER_PORT})`;
    try {
      await orca.host.call('statusBar.update', {
        id: 'miyoo-status',
        text,
        tone: status?.ok ? 'success' : 'warning',
        tooltip,
      });
    } catch (error) {
      orca.log(`statusBar.update failed: ${error?.message ?? error}`);
    }
    return status;
  }

  try {
    await ensureServerRunning();
  } catch (error) {
    orca.log(`initial server start failed: ${error?.message ?? error}`);
  }
  await refreshStatusBar();

  const heartbeat = setInterval(async () => {
    try {
      const current = await fetchServerStatus(CANVAS_ORIGIN);
      if (!current?.ok || current.version !== RUNTIME_VERSION) {
        await ensureServerRunning();
      }
      await refreshStatusBar();
    } catch (error) {
      orca.log(`heartbeat error: ${error?.message ?? error}`);
    }
  }, 60000);
  heartbeat.unref?.();

  orca.commands.register('miyoo.canvas.status', async () => {
    const [status, workspace] = await Promise.all([refreshStatusBar(), readActiveWorkspace(orca)]);
    return JSON.stringify({
      ok: Boolean(status?.ok),
      runtimeVersion: RUNTIME_VERSION,
      runtimeDir: runtimeInfo.runtime,
      server: status,
      workspace,
    }, null, 2);
  });

  orca.commands.register('miyoo.canvas.openOrcaTab', async () => {
    const status = await fetchServerStatus(CANVAS_ORIGIN);
    if (!status?.ok) {
      await ensureServerRunning().catch(() => null);
      await refreshStatusBar();
    }
    const workspace = await readActiveWorkspace(orca);
    const selector = workspace?.workspaceId || 'active';
    const attempts = [];
    for (const cmd of ['orca', ORCA_FALLBACK]) {
      const result = await runExec(cmd, ['tab', 'create', '--url', CANVAS_ORIGIN + '/', '--worktree', selector, '--json']);
      attempts.push(result);
      if (result.ok) break;
    }
    return JSON.stringify({ origin: CANVAS_ORIGIN, workspace, attempts }, null, 2);
  });

  orca.commands.register('miyoo.canvas.openSystem', async () => {
    const status = await fetchServerStatus(CANVAS_ORIGIN);
    if (!status?.ok) {
      await ensureServerRunning().catch(() => null);
      await refreshStatusBar();
    }
    const result = await openSystemUrl(CANVAS_ORIGIN + '/');
    return JSON.stringify({ origin: CANVAS_ORIGIN, result }, null, 2);
  });
}

export async function deactivate() {}
