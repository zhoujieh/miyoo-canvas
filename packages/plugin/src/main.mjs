import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  canvasOriginFor,
  fetchServerStatus,
  findSystemNode,
  isBuiltinExampleProject,
  samePath,
} from '@miyoo/server/control';
import { diagnoseSurfaceEnvironment } from '@miyoo/server/surface-doctor';
import { miyooHome, resolveProjectLocation } from '@miyoo/server/project-location';
import { resolveSafeCwd } from '@miyoo/server/runtime-utils';
import { RUNTIME_VERSION } from '@miyoo/server/version';
import {
  checkRemoteLatestVersion,
  DEFAULT_PLUGIN_KEY,
  normalizeUpdateReceipt,
  parseOrcaPluginList,
  REMOTE_CHECK_INTERVAL_MS,
  resolveUpdatePrecheck,
} from './update-helper.mjs';
import { categorizeReleaseNotes, loadPluginChangelog } from './changelog-helper.mjs';
import { ensureServerForOpen, extractCliError, openSystemUrl, runExec } from './canvas-open-helper.mjs';
import { writeClipboardText } from './clipboard-helper.mjs';
import {
  ensureRuntimeDropped,
  parseTempRuntimeOwnerPid,
  PLUGIN_ROOT,
  resolvePluginRoot,
} from './runtime-dropper.mjs';
import {
  createServerController,
  readActiveWorkspace,
  resolveInitialTarget,
  SERVER_PORT,
} from './server-controller.mjs';

export {
  createServerController,
  ensureRuntimeDropped,
  parseTempRuntimeOwnerPid,
  resolveInitialTarget,
  resolvePluginRoot,
  runExec,
  SERVER_PORT,
};

const CANVAS_ORIGIN = canvasOriginFor(SERVER_PORT);
const ORCA_FALLBACK = '/Applications/Orca.app/Contents/Resources/bin/orca';
const HERE = path.dirname(fileURLToPath(import.meta.url));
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

    orca.panels.handle('miyoo.checkEnvironment', async () => {
      const [status, workspace] = await Promise.all([
        fetchServerStatus(CANVAS_ORIGIN).catch(() => null),
        readActiveWorkspace(orca).catch(() => null),
      ]);
      const candidates = [workspace?.path, status?.projectDir].filter(Boolean);
      let projectDir = null;
      for (const candidate of candidates) {
        const location = await resolveProjectLocation(candidate).catch(() => null);
        const root = location?.root ?? null;
        if (!root) continue;
        const isStarter = await isBuiltinExampleProject(root, { pluginRoot: PLUGIN_ROOT }).catch(() => false);
        if (!isStarter) {
          projectDir = root;
          break;
        }
      }
      const report = await diagnoseSurfaceEnvironment({ projectDir });
      return {
        ok: true,
        checkedAt: Date.now(),
        projectName: projectDir ? path.basename(projectDir) : null,
        surfaces: report.surfaces,
        autoActions: report.autoActions,
        consentActions: report.consentActions,
        manualGuides: report.manualGuides,
        redLines: report.redLines.rules,
      };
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
