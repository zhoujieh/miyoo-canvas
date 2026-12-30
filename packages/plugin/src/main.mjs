// @ts-check
import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatErrorMessage, isExpectedErrorCode } from '@miyoo/schema/errors';
import {
  canvasOriginFor,
  fetchServerStatus,
  findSystemNode,
  isBuiltinExampleProject,
  samePath,
  stopRunningServer,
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
import { logPluginError } from './plugin-log.mjs';
import {
  ensureRuntimeDropped,
  parseTempRuntimeOwnerPid,
  PLUGIN_ROOT,
  resolvePluginRoot,
} from './runtime-dropper.mjs';
import {
  buildPanelStatePayload,
  fetchPendingChangesCount,
  normalizeProjectSlug,
} from './panel-state-helper.mjs';
import {
  createServerController,
  readActiveWorkspace,
  resolveInitialTarget,
  SERVER_PORT,
} from './server-controller.mjs';

export {
  buildPanelStatePayload,
  createServerController,
  ensureRuntimeDropped,
  fetchPendingChangesCount,
  normalizeProjectSlug,
  parseTempRuntimeOwnerPid,
  resolveInitialTarget,
  resolvePluginRoot,
  runExec,
  SERVER_PORT,
};

const CANVAS_ORIGIN = canvasOriginFor(SERVER_PORT);
const ORCA_FALLBACK = '/Applications/Orca.app/Contents/Resources/bin/orca';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const MISSING_PATH_CODES = /** @type {const} */ (['ENOENT', 'ENOTDIR']);
/** @type {Set<ReturnType<typeof setInterval> | ReturnType<typeof setTimeout>>} */
const activeTimers = new Set();

/**
 * @param {string[]} args
 * @param {Parameters<typeof runExec>[2]} [opts]
 * @returns {Promise<import('./canvas-open-helper.mjs').ExecResult & { attempts: import('./canvas-open-helper.mjs').ExecResult[] }>}
 */
export async function runOrcaCli(args, opts = {}) {
  const cliOpts = { maxOutputBytes: null, maxBuffer: 2 * 1024 * 1024, ...opts };
  /** @type {import('./canvas-open-helper.mjs').ExecResult[]} */
  const attempts = [];
  for (const cmd of ['orca', ORCA_FALLBACK]) {
    const result = await runExec(cmd, args, cliOpts);
    attempts.push(result);
    if (result.ok || result.code !== 'ENOENT') {
      return { ...result, attempts };
    }
  }
  const last = attempts[attempts.length - 1] ?? { cmd: ORCA_FALLBACK, args, ok: false, code: 'ENOENT', stdout: '', stderr: 'orca not found' };
  return { ...last, attempts };
}

/**
 * @param {string | null} [preferredKey]
 * @returns {Promise<Record<string, any> | null>}
 */
async function resolveInstalledPluginInfo(preferredKey = process.env.ORCA_PLUGIN_KEY?.trim() || null) {
  const res = await runOrcaCli(['plugin', 'list', '--json']);
  if (!res.ok) return null;
  return parseOrcaPluginList(res.stdout, { preferredKey });
}

/**
 * @returns {Promise<{ pluginKey: string, fromEnv: boolean, info: Record<string, any> | null }>}
 */
async function resolvePluginKey() {
  const fromEnv = process.env.ORCA_PLUGIN_KEY?.trim();
  if (fromEnv) {
    const info = await resolveInstalledPluginInfo(fromEnv);
    return { pluginKey: fromEnv, fromEnv: true, info };
  }
  const info = await resolveInstalledPluginInfo(null);
  if (info?.pluginKey) {
    return { pluginKey: String(info.pluginKey), fromEnv: false, info };
  }
  return { pluginKey: DEFAULT_PLUGIN_KEY, fromEnv: false, info: null };
}

/**
 * @param {string} receiptPath
 * @param {{ currentVersion?: string, hasUpdate?: boolean }} [options]
 * @returns {Promise<Record<string, any> | null>}
 */
async function readUpdateReceipt(receiptPath, { currentVersion = RUNTIME_VERSION, hasUpdate = false } = {}) {
  try {
    const raw = await readFile(receiptPath, 'utf8');
    const data = JSON.parse(raw);
    return normalizeUpdateReceipt(data, { currentVersion, hasUpdate });
  } catch (error) {
    if (!isExpectedErrorCode(error, MISSING_PATH_CODES)) {
      logPluginError('读取更新回执失败', error);
    }
    return null;
  }
}

/**
 * @param {any} orca
 * @param {{ port?: number, skipBoot?: boolean }} [activateOptions]
 */
export default async function activate(orca, activateOptions = {}) {
  const effectivePort = activateOptions.port ?? SERVER_PORT;
  const effectiveOrigin = effectivePort === SERVER_PORT ? CANVAS_ORIGIN : canvasOriginFor(effectivePort);
  const runtimeInfo = await ensureRuntimeDropped(PLUGIN_ROOT);
  const serverScript = path.join(runtimeInfo.runtime, 'server', 'server.mjs');
  const canvasDist = path.join(runtimeInfo.runtime, 'canvas-dist');
  const changelogData = await loadPluginChangelog(PLUGIN_ROOT, RUNTIME_VERSION);

  /** @type {{ checking: boolean, checkedAt: number | null, latestVersion: string | null, latestTag: string | null, notes: string, releaseUrl: string | null, source: string | null, hasUpdate: boolean, error: string | null }} */
  const remoteState = {
    checking: false, checkedAt: null, latestVersion: null, latestTag: null,
    notes: '', releaseUrl: null, source: null, hasUpdate: false, error: null,
  };
  /** @type {Promise<typeof remoteState> | null} */
  let remoteCheckPromise = null;
  let updateInFlight = false;
  /** @type {Record<string, any> | null} */
  let pluginInfoCache = null;
  const receiptPath = path.join(miyooHome(undefined), 'plugin-update-receipt.json');

  const controller = createServerController({
    orca,
    pluginRoot: PLUGIN_ROOT,
    port: effectivePort,
    serverScript,
    canvasDist,
    expectedVersion: runtimeInfo.version,
    getUpdateState: () => remoteState,
  });

  /**
   * @param {any} [statusOverride]
   */
  async function buildPanelState(statusOverride = null) {
    const status = statusOverride ?? await fetchServerStatus(effectiveOrigin);
    if (!pluginInfoCache) {
      pluginInfoCache = await resolveInstalledPluginInfo().catch((/** @type {unknown} */ error) => {
        logPluginError('解析已安装插件信息失败', error);
        return null;
      });
    }
    const receipt = await readUpdateReceipt(receiptPath, {
      currentVersion: RUNTIME_VERSION,
      hasUpdate: Boolean(remoteState.hasUpdate),
    });
    const activeUpdating = updateInFlight || receipt?.status === 'running';
    const activeSlug = status?.ok ? normalizeProjectSlug(status?.slug) : null;
    const pendingChangesCount = activeSlug
      ? await fetchPendingChangesCount(effectiveOrigin, activeSlug, { timeoutMs: 1200 })
      : null;
    return buildPanelStatePayload({
      status,
      port: effectivePort,
      origin: effectiveOrigin,
      currentVersion: RUNTIME_VERSION,
      pluginKey: process.env.ORCA_PLUGIN_KEY?.trim() || pluginInfoCache?.pluginKey || DEFAULT_PLUGIN_KEY,
      isDev: Boolean(pluginInfoCache?.isDev),
      remoteState,
      updating: activeUpdating,
      receipt,
      pendingChangesCount,
      changelog: {
        current: changelogData.current,
        history: changelogData.history,
        remote: remoteState.notes ? categorizeReleaseNotes(remoteState.notes) : null,
      },
    });
  }

  /**
   * @param {any} [statusOverride]
   */
  async function notifyPanelState(statusOverride = null) {
    if (!orca?.panels?.post) return;
    try {
      const payload = await buildPanelState(statusOverride);
      await orca.panels.post('miyoo.stateChanged', payload);
    } catch (error) {
      orca.log?.(`panels.post failed: ${formatErrorMessage(error)}`);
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
          remoteState.latestVersion = res.version ?? null;
          remoteState.latestTag = res.tag ?? null;
          remoteState.notes = res.notes ?? '';
          remoteState.releaseUrl = res.url ?? null;
          remoteState.source = res.source ?? null;
          remoteState.hasUpdate = Boolean(res.hasUpdate);
          remoteState.error = null;
        } else {
          remoteState.error = res.error ?? 'check_failed';
        }
      } catch (error) {
        remoteState.error = formatErrorMessage(error);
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

  if (!activateOptions.skipBoot) {
    try {
      await controller.ensureServerRunning();
    } catch (error) {
      orca.log?.(`initial server start failed: ${formatErrorMessage(error)}`);
    }
    await controller.refreshStatusBar();
  }

  const heartbeat = setInterval(async () => {
    try {
      await controller.checkAndRestartIfNeeded();
      await controller.refreshStatusBar();
    } catch (error) {
      orca.log(`heartbeat error: ${formatErrorMessage(error)}`);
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
        res = await runOrcaCli(['plugin', 'open', String(info.pluginKey), '--panel', 'miyoo-status', '--json']);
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

  /**
   * @param {import('./server-controller.mjs').ActiveWorkspace | null} workspace
   * @returns {Promise<string>}
   */
  async function resolveOpenUrl(workspace) {
    const status = await fetchServerStatus(CANVAS_ORIGIN);
    if (workspace?.path && Array.isArray(status?.projects)) {
      const location = await resolveProjectLocation(workspace.path).catch((/** @type {unknown} */ error) => {
        if (!isExpectedErrorCode(error, MISSING_PATH_CODES)) {
          logPluginError('解析打开链接项目路径失败', error);
        }
        return null;
      });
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
    orca.panels.handle('miyoo.openProject', async (/** @type {{ slug?: unknown, projectDir?: unknown, target?: unknown } | undefined} */ input) => {
      const target = input?.target === 'system' ? 'system' : 'orca';
      const prep = await ensureServerForOpen({ origin: CANVAS_ORIGIN, fetchStatus: fetchServerStatus, controller });
      if (!prep.ok) {
        return { ok: false, error: prep.error, origin: CANVAS_ORIGIN, target };
      }
      const status = prep.status ?? await fetchServerStatus(CANVAS_ORIGIN);
      const projects = Array.isArray(status?.projects) ? status.projects : [];
      const requestedSlug = normalizeProjectSlug(input?.slug);
      const requestedDir = typeof input?.projectDir === 'string' && input.projectDir.trim()
        ? input.projectDir.trim()
        : null;

      /** @type {string | null} */
      let resolvedSlug = null;
      if (requestedSlug) {
        const matched = projects.find((/** @type {any} */ item) => normalizeProjectSlug(item?.slug) === requestedSlug);
        resolvedSlug = matched?.slug ? normalizeProjectSlug(matched.slug) : requestedSlug;
      } else if (requestedDir) {
        for (const item of projects) {
          if (item?.slug && item?.projectDir && await samePath(item.projectDir, requestedDir)) {
            resolvedSlug = normalizeProjectSlug(item.slug);
            break;
          }
        }
      }

      const workspace = await readActiveWorkspace(orca);
      const targetUrl = resolvedSlug
        ? `${CANVAS_ORIGIN}/${encodeURIComponent(resolvedSlug)}/`
        : await resolveOpenUrl(workspace);

      if (target === 'system') {
        const result = await openSystemUrl(targetUrl);
        if (!result?.ok) {
          return {
            ok: false,
            error: extractCliError(result, '无法唤起系统浏览器打开画布'),
            origin: CANVAS_ORIGIN,
            url: targetUrl,
            slug: resolvedSlug,
            target,
            result,
          };
        }
        return { ok: true, origin: CANVAS_ORIGIN, url: targetUrl, slug: resolvedSlug, target, result };
      }

      const selector = workspace?.workspaceId || 'active';
      const res = await runOrcaCli(['tab', 'create', '--url', targetUrl, '--worktree', selector, '--focus', '--json']);
      if (!res.ok) {
        return {
          ok: false,
          error: extractCliError(res, '在 Orca 中打开画布标签页失败'),
          origin: CANVAS_ORIGIN,
          url: targetUrl,
          slug: resolvedSlug,
          target,
          workspace,
          attempts: res.attempts,
        };
      }
      return { ok: true, origin: CANVAS_ORIGIN, url: targetUrl, slug: resolvedSlug, target, workspace, attempts: res.attempts };
    });

    orca.panels.handle('miyoo.restartServer', async () => {
      try {
        await stopRunningServer({
          origin: CANVAS_ORIGIN,
          port: SERVER_PORT,
          miyooHomeDir: miyooHome(undefined),
        });
        const started = await controller.ensureServerRunning();
        const status = await controller.refreshStatusBar();
        if (started?.action === 'skipped' || !status?.ok) {
          return {
            ok: false,
            error: '重启本地画布服务失败：未找到可用的画布项目或内置启动示例',
            state: await buildPanelState(status),
          };
        }
        const state = await buildPanelState(status);
        await notifyPanelState(status);
        return { ok: true, state };
      } catch (error) {
        const status = await fetchServerStatus(CANVAS_ORIGIN).catch((/** @type {unknown} */ statusError) => {
          logPluginError('重启失败后回读画布服务状态失败', statusError);
          return null;
        });
        return {
          ok: false,
          error: `重启本地画布服务失败：${formatErrorMessage(error)}`,
          state: await buildPanelState(status),
        };
      }
    });
    orca.panels.handle('miyoo.copyText', async (/** @type {{ text?: unknown } | undefined} */ input) => {
      const text = typeof input?.text === 'string' ? input.text : '';
      return writeClipboardText(text);
    });

    orca.panels.handle('miyoo.checkEnvironment', async () => {
      const [status, workspace] = await Promise.all([
        fetchServerStatus(CANVAS_ORIGIN).catch((/** @type {unknown} */ error) => {
          logPluginError('检查画布服务状态失败', error);
          return null;
        }),
        readActiveWorkspace(orca).catch((/** @type {unknown} */ error) => {
          logPluginError('读取当前工作区失败', error);
          return null;
        }),
      ]);
      const candidates = [workspace?.path, status?.projectDir].filter((item) => typeof item === 'string' && item.length > 0);
      /** @type {string | null} */
      let projectDir = null;
      for (const candidate of candidates) {
        const location = await resolveProjectLocation(candidate).catch((/** @type {unknown} */ error) => {
          if (!isExpectedErrorCode(error, MISSING_PATH_CODES)) {
            logPluginError('解析环境体检项目路径失败', error);
          }
          return null;
        });
        const root = location?.root ?? null;
        if (!root) continue;
        const isStarter = await isBuiltinExampleProject(root, { pluginRoot: PLUGIN_ROOT }).catch((/** @type {unknown} */ error) => {
          logPluginError('检查内置示例项目失败', error);
          return false;
        });
        if (!isStarter) {
          projectDir = root;
          break;
        }
      }
      const report = await diagnoseSurfaceEnvironment({ projectDir: /** @type {any} */ (projectDir) });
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

    orca.panels.handle('miyoo.runUpdate', async (/** @type {{ targetVersion?: unknown } | undefined} */ input) => {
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
      const initialReceipt = { status: 'running', pluginKey: resolved.pluginKey, fromVersion: RUNTIME_VERSION, targetVersion, startedAt: Date.now() };
      await mkdir(path.dirname(receiptPath), { recursive: true });
      await writeFile(receiptPath, JSON.stringify(initialReceipt, null, 2) + '\n', 'utf8');
      await notifyPanelState();

      try {
        spawnUpdateRunner({ pluginKey: resolved.pluginKey, receiptPath, fromVersion: RUNTIME_VERSION, targetVersion });
        const deadline = Date.now() + 20000;
        while (Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 250));
          const current = await readUpdateReceipt(receiptPath, { currentVersion: RUNTIME_VERSION, hasUpdate: Boolean(remoteState.hasUpdate) });
          if (current && current.status !== 'running') return current;
        }
        return await readUpdateReceipt(receiptPath, { currentVersion: RUNTIME_VERSION, hasUpdate: Boolean(remoteState.hasUpdate) }) ?? initialReceipt;
      } finally {
        updateInFlight = false;
        await notifyPanelState();
      }
    });
  }
}

/**
 * @param {{
 *   findNode?: typeof findSystemNode, baseEnv?: NodeJS.ProcessEnv, runnerScript?: string,
 *   pluginKey?: string, receiptPath?: string, fromVersion?: string, targetVersion?: string | null,
 *   preferredCwd?: string, stderrFd?: number,
 * }} [options]
 */
export function buildUpdateRunnerLaunch({
  findNode = findSystemNode, baseEnv = process.env, runnerScript = path.join(HERE, 'update-runner.mjs'),
  pluginKey = DEFAULT_PLUGIN_KEY, receiptPath = '', fromVersion = RUNTIME_VERSION,
  targetVersion = null, preferredCwd = undefined, stderrFd = undefined,
} = {}) {
  const node = findNode();
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...baseEnv, ...node.env };
  if (!node.env?.ELECTRON_RUN_AS_NODE) delete env.ELECTRON_RUN_AS_NODE;
  const args = [runnerScript, '--plugin-key', pluginKey, '--receipt', receiptPath, '--from', fromVersion];
  if (targetVersion) args.push('--target', targetVersion);
  const safeCwd = resolveSafeCwd(preferredCwd);
  /** @type {import('node:child_process').StdioOptions} */
  const stdio = ['ignore', 'ignore', typeof stderrFd === 'number' ? stderrFd : 'pipe'];
  return {
    cmd: node.cmd,
    args,
    spawnOpts: { detached: true, stdio, env, ...(safeCwd ? { cwd: safeCwd } : {}) },
  };
}

/**
 * 启动脱离后台更新子进程：将 stderr 重定向至日志 fd 并绑定 error 监听防静默吞错与未捕获崩溃
 * @param {Parameters<typeof buildUpdateRunnerLaunch>[0] & { spawnImpl?: typeof spawn, logPath?: string }} [options]
 */
export function spawnUpdateRunner(options = {}) {
  const { spawnImpl = spawn, logPath: explicitLogPath, ...launchOpts } = options;
  const logFile = explicitLogPath || (launchOpts.receiptPath
    ? path.join(path.dirname(launchOpts.receiptPath), 'plugin-update-runner.log')
    : path.join(miyooHome(undefined), 'plugin-update-runner.log'));
  mkdirSync(path.dirname(logFile), { recursive: true });
  const stderrFd = openSync(logFile, 'a', 0o600);
  try {
    const launch = buildUpdateRunnerLaunch({ ...launchOpts, stderrFd });
    const child = spawnImpl(launch.cmd, launch.args, launch.spawnOpts);
    child.on?.('error', (/** @type {unknown} */ err) => logPluginError('启动后台更新进程失败', err));
    child.unref?.();
    return { child, logFile, launch };
  } finally {
    try { closeSync(stderrFd); } catch { /* 父进程释放副本句柄 */ }
  }
}

export async function deactivate() {
  for (const timer of activeTimers) {
    clearInterval(timer);
    clearTimeout(timer);
  }
  activeTimers.clear();
}
