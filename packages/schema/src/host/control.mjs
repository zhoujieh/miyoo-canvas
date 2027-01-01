// @ts-check
import { spawn } from 'node:child_process';
import { closeSync, openSync, readFileSync, unlinkSync } from 'node:fs';
import { lstat, readFile, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { disposeQuietly, formatErrorMessage, ignoreExpectedError, isExpectedErrorCode } from '../errors.mjs';
import { DEFAULT_SERVER_PORT, hasValidCanvasProject, legacyProbeLockFilePath, lockFilePath } from './location.mjs';
import { findSystemNode, resolveNeutralCwd } from './node-runtime.mjs';
import {
  canvasOriginFor,
  fetchServerStatus,
  isCanvasServerPid,
  isValidStatusPayload,
  localRequest,
  lockFileExists,
  pidAlive,
  portFromOrigin,
  readLegacyServerLock,
  readServerLock,
  statusMatchesTargetPort,
} from './process.mjs';
import { buildSanitizedOrcaEnv, redactHostText } from './redact.mjs';
import { readRecentProjects, recordRecentProject, samePath } from './registry.mjs';

const CONTROL_STDERR_TAIL_LIMIT = 2000;
export const LEGACY_CANVAS_HOSTNAME = 'canvas.localhost';

/** @param {string} label @param {unknown} error */
function logUnexpected(label, error) {
  console.error(`[miyoo-control] ${label}: ${redactHostText(formatErrorMessage(error))}`);
}

/** @param {string} filePath @param {string} label */
async function unlinkQuietly(filePath, label) {
  await disposeQuietly(() => unlink(filePath), error => {
    if (!isExpectedErrorCode(error, ['ENOENT'])) logUnexpected(label, error);
  });
}

/** @param {number} pid @param {NodeJS.Signals} signal */
function killQuietly(pid, signal) {
  disposeQuietly(() => process.kill(pid, signal), error => {
    if (!isExpectedErrorCode(error, ['ESRCH'])) logUnexpected(`向进程 ${pid} 发送 ${signal} 失败`, error);
  });
}

/**
 * @param {string} primaryOrigin
 * @param {number} port
 * @param {{ timeoutMs?: number }} [options]
 */
async function probeServerStatusWithLegacyFallback(primaryOrigin, port, { timeoutMs = 1500 } = {}) {
  const primaryStatus = await fetchServerStatus(primaryOrigin, { timeoutMs });
  if (isValidStatusPayload(primaryStatus)) {
    return { status: primaryStatus, origin: primaryOrigin, viaLegacyHost: false };
  }
  const primaryHost = (() => {
    try { return new URL(primaryOrigin).hostname; } catch { return null; }
  })();
  if (primaryHost === LEGACY_CANVAS_HOSTNAME) {
    return { status: primaryStatus, origin: primaryOrigin, viaLegacyHost: false };
  }
  const legacyOrigin = canvasOriginFor(port, LEGACY_CANVAS_HOSTNAME);
  const legacyStatus = await fetchServerStatus(legacyOrigin, { timeoutMs });
  if (isValidStatusPayload(legacyStatus)) {
    console.error(`[miyoo-control] 通过旧主机名路径(${LEGACY_CANVAS_HOSTNAME})探测到旧版画布服务: port=${port}, pid=${legacyStatus?.pid}`);
    return { status: legacyStatus, origin: legacyOrigin, viaLegacyHost: true };
  }
  return { status: primaryStatus ?? legacyStatus, origin: primaryOrigin, viaLegacyHost: false };
}

/**
 * @param {import('./process.mjs').ServerLockRecord | null | undefined} lock
 * @param {number} port
 * @param {{ timeoutMs?: number }} [options]
 */
export async function verifyLockHolder(lock, port, { timeoutMs = 1000 } = {}) {
  if (!lock || typeof lock !== 'object' || !Number.isSafeInteger(lock.pid) || /** @type {number} */ (lock.pid) <= 0) {
    return { valid: false, status: null, reason: '锁记录缺少有效 pid' };
  }
  const lockPid = /** @type {number} */ (lock.pid);
  if (lock.port !== undefined && lock.port !== port) {
    return { valid: false, status: null, reason: `锁记录端口(${lock.port})与目标端口(${port})不匹配` };
  }
  if (!pidAlive(lockPid)) {
    return { valid: false, status: null, reason: `进程 ${lockPid} 已退出` };
  }
  if (!(await isCanvasServerPid(lockPid))) {
    return { valid: false, status: null, reason: `进程 ${lockPid} 不是画布服务` };
  }
  const origin = canvasOriginFor(port);
  const { status, viaLegacyHost } = await probeServerStatusWithLegacyFallback(origin, port, { timeoutMs });
  if (!status?.ok || status.pid !== lockPid || !statusMatchesTargetPort(status, port)) {
    return {
      valid: false,
      status,
      reason: `端口 ${port} 的 /api/status 返回 pid(${status?.pid ?? '无响应'})、port(${status?.port ?? '缺失'}) 与锁记录(pid=${lockPid}, port=${port}) 不一致`,
    };
  }
  return { valid: true, status, reason: viaLegacyHost ? '锁持有者与旧主机名路径端口状态一致' : '锁持有者与端口状态一致' };
}

/** @param {{ origin: string, port: number, pid?: number | null, timeoutMs?: number, miyooHomeDir?: string }} options */
async function waitForStop({ origin, port, pid, timeoutMs = 2500, miyooHomeDir }) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const [status, lockPresent] = await Promise.all([fetchServerStatus(origin), lockFileExists(port, miyooHomeDir)]);
    const alive = pid ? pidAlive(pid) : false;
    if (!status && !alive && !lockPresent) return true;
    await delay(50);
  }
  return false;
}

/** @param {string} origin @param {string} [miyooHomeDir] */
export async function stopLegacyProbeIfPresent(origin, miyooHomeDir) {
  const port = portFromOrigin(origin);
  const legacyLockPath = legacyProbeLockFilePath(miyooHomeDir);
  const legacyLockStat = await ignoreExpectedError(() => lstat(legacyLockPath), ['ENOENT', 'ENOTDIR'], null);
  /** @type {import('./process.mjs').ServerLockRecord | null} */
  let legacyLock = null;
  if (legacyLockStat) {
    try {
      legacyLock = JSON.parse(await readFile(legacyLockPath, 'utf8'));
    } catch (error) {
      if (!isExpectedErrorCode(error, ['ENOENT']) && !(error instanceof SyntaxError)) {
        logUnexpected('读取旧探针锁失败', error);
      }
    }
  }
  if (legacyLock?.port !== undefined && legacyLock.port !== port) return false;

  const [legacyRes, apiStatus] = await Promise.all([
    localRequest(origin, '/status', { hostHeader: `127.0.0.1:${port}` }),
    fetchServerStatus(origin),
  ]);
  const statusPayload = legacyRes?.status === 200 && Number.isSafeInteger(legacyRes.json?.pid)
    ? legacyRes.json
    : (apiStatus?.ok && Number.isSafeInteger(apiStatus.pid) ? apiStatus : null);
  const portPid = typeof statusPayload?.pid === 'number' ? statusPayload.pid : null;

  if (!portPid) {
    if (legacyLockStat && (legacyLock?.port === port || (legacyLock?.port === undefined && port === DEFAULT_SERVER_PORT) || !legacyLock || !pidAlive(legacyLock?.pid))) {
      console.error(`[miyoo-control] 清理失效旧探针锁: port=${port}, lockPid=${legacyLock?.pid ?? 'none'}, 依据=端口状态无响应且不执行 kill`);
      await unlinkQuietly(legacyLockPath, '清理失效旧探针锁失败');
    }
    return false;
  }
  if (!statusMatchesTargetPort(statusPayload, port)) {
    console.error(`[miyoo-control] 拒绝终止旧探针服务: pid=${portPid}, port=${port}, 依据=状态端口(${statusPayload?.port ?? '缺失'}) 与目标端口不一致`);
    return false;
  }
  if (!Number.isSafeInteger(legacyLock?.pid) || legacyLock?.pid !== portPid) {
    console.error(`[miyoo-control] 旧探针锁 PID(${legacyLock?.pid ?? 'none'}) 与端口 ${port} 状态 PID(${portPid}) 不一致，跳过终止`);
    if (legacyLockStat && (legacyLock?.port === port || (legacyLock?.port === undefined && port === DEFAULT_SERVER_PORT) || !legacyLock || !pidAlive(legacyLock?.pid))) {
      await unlinkQuietly(legacyLockPath, '清理不一致旧探针锁失败');
    }
    return false;
  }
  if (!(await isCanvasServerPid(portPid, { allowLegacyProbe: true }))) {
    console.error(`[miyoo-control] 拒绝终止非画布服务进程: pid=${portPid}, port=${port}, 依据=isCanvasServerPid 为假`);
    if (legacyLockStat) await unlinkQuietly(legacyLockPath, '清理旧探针锁失败');
    return false;
  }

  console.error(`[miyoo-control] 发送 SIGTERM 终止旧探针服务: pid=${portPid}, port=${port}, 依据=isCanvasServerPid 为真且端口状态返回同一 pid`);
  killQuietly(portPid, 'SIGTERM');
  const deadline = performance.now() + 2500;
  while (performance.now() < deadline) {
    const stillAlive = pidAlive(portPid);
    const stillServing = Boolean(await localRequest(origin, '/status', { hostHeader: `127.0.0.1:${port}` })) || Boolean(await fetchServerStatus(origin));
    if (!stillAlive && !stillServing) {
      await unlinkQuietly(legacyLockPath, '清理已退出旧探针锁失败');
      return true;
    }
    await delay(50);
  }
  if (!pidAlive(portPid)) {
    await unlinkQuietly(legacyLockPath, '清理已退出旧探针锁失败');
    return true;
  }
  return false;
}

/** @param {{ origin?: string, lock?: import('./process.mjs').ServerLockRecord | null, port?: number, miyooHomeDir?: string }} [options] */
export async function stopRunningServer({ origin, lock, port: explicitPort, miyooHomeDir } = {}) {
  const port = explicitPort ?? (origin ? portFromOrigin(origin) : (Number.isInteger(lock?.port) ? /** @type {number} */ (lock?.port) : DEFAULT_SERVER_PORT));
  const primaryOrigin = origin ?? canvasOriginFor(port);
  const currentLock = lock && (lock.port === undefined || lock.port === port) ? lock : await readServerLock(port, miyooHomeDir);
  let probe = await probeServerStatusWithLegacyFallback(primaryOrigin, port);
  let status = probe.status;
  let targetOrigin = probe.origin;

  let shutdownToken = typeof currentLock?.token === 'string' ? currentLock.token : undefined;
  if (!shutdownToken && status?.ok) {
    const legacy = await readLegacyServerLock(miyooHomeDir);
    if (legacy && legacy.pid === status.pid && (legacy.port === undefined || legacy.port === port) && typeof legacy.token === 'string') {
      shutdownToken = legacy.token;
    }
  }

  if (status?.ok && shutdownToken && (!currentLock?.pid || currentLock.pid === status.pid) && statusMatchesTargetPort(status, port)) {
    const hostLabel = probe.viaLegacyHost ? `旧主机名路径(${LEGACY_CANVAS_HOSTNAME})` : '当前主机名';
    console.error(`[miyoo-control] 发送 /api/shutdown 关闭画布服务(${hostLabel}): pid=${status.pid}, port=${port}, 依据=控制令牌与 /api/status 一致`);
    await localRequest(targetOrigin, '/api/shutdown', {
      method: 'POST',
      headers: { 'X-Miyoo-Control-Token': shutdownToken },
    });
    const statusPid = typeof status.pid === 'number' ? status.pid : null;
    if (await waitForStop({ origin: targetOrigin, port, pid: statusPid, timeoutMs: 2500, miyooHomeDir })) return true;
    probe = await probeServerStatusWithLegacyFallback(primaryOrigin, port);
    status = probe.status;
    targetOrigin = probe.origin;
  }

  if (status?.ok && Number.isSafeInteger(status.pid)) {
    const targetPid = /** @type {number} */ (status.pid);
    if (!statusMatchesTargetPort(status, port)) {
      console.error(`[miyoo-control] 拒绝终止进程: pid=${targetPid}, port=${port}, 依据=/api/status 返回端口(${status.port ?? '缺失'}) 与目标端口不一致`);
    } else if (await isCanvasServerPid(targetPid)) {
      const hostLabel = probe.viaLegacyHost ? `旧主机名路径(${LEGACY_CANVAS_HOSTNAME})` : '当前主机名';
      console.error(`[miyoo-control] 发送 SIGTERM 终止画布服务(${hostLabel}): pid=${targetPid}, port=${port}, 依据=isCanvasServerPid 为真且 /api/status 返回同一 pid 与端口`);
      killQuietly(targetPid, 'SIGTERM');
      if (await waitForStop({ origin: targetOrigin, port, pid: targetPid, timeoutMs: 2500, miyooHomeDir })) return true;
      if (!pidAlive(targetPid) && !(await fetchServerStatus(targetOrigin))) {
        await unlinkQuietly(lockFilePath(port, miyooHomeDir), '清理已退出画布服务锁失败');
      }
    } else {
      console.error(`[miyoo-control] 拒绝终止进程: pid=${targetPid}, port=${port}, 依据=isCanvasServerPid 为假`);
    }
  } else if (currentLock?.pid || await lockFileExists(port, miyooHomeDir)) {
    console.error(`[miyoo-control] 跳过 kill 并按失效锁处理: lockPid=${currentLock?.pid ?? 'none'}, port=${port}, 依据=未获取到匹配的 /api/status 第二证据`);
  }

  if (!(await fetchServerStatus(targetOrigin)) && await lockFileExists(port, miyooHomeDir)) {
    const latestLock = await readServerLock(port, miyooHomeDir);
    const lockOwner = latestLock ?? currentLock;
    if (typeof lockOwner?.pid === 'number' && pidAlive(lockOwner.pid) && await isCanvasServerPid(lockOwner.pid)) {
      console.error(`[miyoo-control] 拒绝清理存活画布服务锁: lockPid=${lockOwner.pid}, port=${port}, 依据=进程存活且为画布服务`);
    } else {
      await unlinkQuietly(lockFilePath(port, miyooHomeDir), '清理失效画布服务锁失败');
    }
  }
  return !(await fetchServerStatus(targetOrigin)) && !(await lockFileExists(port, miyooHomeDir));
}

/** @param {string} projectDir @param {string | undefined} miyooHomeDir @returns {Promise<string | undefined>} */
async function findRecentSlugForProject(projectDir, miyooHomeDir) {
  const existingRecent = await readRecentProjects({ miyooHomeDir }).catch(() => ({ projects: [] }));
  for (const item of existingRecent.projects) {
    if (await samePath(item.projectDir, projectDir)) return item.slug ?? undefined;
  }
  return undefined;
}

/**
 * @param {{ trackRecent: boolean, projectDir: string, profileDir?: string | null, slug?: string, title?: string, miyooHomeDir?: string, pluginRoot?: string }} opts
 */
async function recordRecentProjectQuietly({ trackRecent, projectDir, profileDir, slug, title, miyooHomeDir, pluginRoot }) {
  if (!trackRecent || !(await hasValidCanvasProject(projectDir))) {
    return { recordedEntry: null, registryWarning: null };
  }
  try {
    const entry = await recordRecentProject({ projectDir, profileDir: profileDir ?? null, slug, title, miyooHomeDir, pluginRoot });
    return { recordedEntry: entry, registryWarning: null };
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'SLUG_CONFLICT') throw error;
    const warning = redactHostText(formatErrorMessage(error));
    console.error(`[miyoo-control] 写入项目登记表失败，已降级为仅内存登记: ${warning}`);
    return { recordedEntry: null, registryWarning: warning };
  }
}

/**
 * @param {{ origin: string, port: number, miyooHomeDir?: string, lock: import('./process.mjs').ServerLockRecord | null, projectDir: string, profileDir?: string | null, slug?: string, title?: string }} opts
 */
async function registerProjectOnRunningServer({ origin, port, miyooHomeDir, lock, projectDir, profileDir, slug, title }) {
  /** @param {import('./process.mjs').ServerLockRecord | null} activeLock */
  const sendRegister = activeLock => localRequest(origin, '/api/projects/register', {
    method: 'POST',
    headers: activeLock?.token ? { 'X-Miyoo-Control-Token': String(activeLock.token) } : {},
    body: { projectDir, profileDir: profileDir ?? null, slug, title },
    timeoutMs: 2500,
  });
  let regRes = await sendRegister(lock);
  if (regRes?.status === 403) {
    const healedLock = await readServerLock(port, miyooHomeDir);
    if (healedLock?.token && healedLock.token !== lock?.token) regRes = await sendRegister(healedLock);
  }
  if (regRes?.status === 403) {
    console.error(`[miyoo-control] 向端口 ${port} 登记项目遇到不可自愈的 403，改走平滑重启恢复`);
    return null;
  }
  if (!regRes || !regRes.status || regRes.status < 200 || regRes.status >= 300 || !regRes.json?.ok) {
    const reason = (typeof regRes?.json?.message === 'string' && regRes.json.message) || (regRes ? `HTTP ${regRes.status}` : '服务无响应');
    const err = /** @type {Error & { code?: string }} */ (new Error(`向画布服务登记项目失败：${reason}`));
    if (regRes?.json?.code) err.code = String(regRes.json.code);
    throw err;
  }
  return /** @type {Record<string, unknown> | null} */ (regRes.json.project ?? null);
}

/** @param {{ child: import('node:child_process').ChildProcess | Record<string, unknown>, port: number, miyooHomeDir?: string, killGraceMs?: number }} params */
async function terminateUnlockedBootChild({ child, port, miyooHomeDir, killGraceMs = 1500 }) {
  const proc = /** @type {import('node:child_process').ChildProcess} */ (child);
  const pid = proc?.pid;
  const currentLock = await ignoreExpectedError(() => readServerLock(port, miyooHomeDir), ['ENOENT', 'ENOTDIR'], null);
  if (Number.isSafeInteger(pid) && /** @type {number} */ (pid) > 0 && currentLock?.pid === pid) return false;
  const signalChild = (/** @type {NodeJS.Signals} */ sig) => {
    if (!proc || (proc.exitCode !== null && proc.exitCode !== undefined) || (proc.signalCode !== null && proc.signalCode !== undefined)) return;
    if (process.platform !== 'win32' && Number.isSafeInteger(pid) && /** @type {number} */ (pid) > 0) {
      let sent = false;
      disposeQuietly(() => { process.kill(-/** @type {number} */ (pid), sig); sent = true; });
      if (sent) return;
    }
    if (typeof proc.kill === 'function') disposeQuietly(() => proc.kill(sig));
    else if (Number.isSafeInteger(pid) && /** @type {number} */ (pid) > 0) killQuietly(/** @type {number} */ (pid), sig);
  };
  signalChild('SIGTERM');
  const forceTimer = setTimeout(() => {
    const stillAlive = Number.isSafeInteger(pid) && /** @type {number} */ (pid) > 0
      ? pidAlive(pid)
      : Boolean(proc && (proc.exitCode === null || proc.exitCode === undefined) && (proc.signalCode === null || proc.signalCode === undefined));
    if (stillAlive) signalChild('SIGKILL');
  }, killGraceMs);
  forceTimer.unref?.();
  proc?.once?.('exit', () => clearTimeout(forceTimer));
  return true;
}

/**
 * @param {{
 *   origin: string,
 *   port: number,
 *   miyooHomeDir?: string,
 *   hadRunningServer: boolean,
 *   node: { cmd: string, env: Record<string, string> },
 *   args: string[],
 *   env: Record<string, string | undefined>,
 *   safeCwd?: string,
 *   bootTimeoutMs: number,
 *   bootKillGraceMs: number,
 *   spawnImpl: typeof spawn,
 *   tryRecordRecent: (resolvedSlug?: string, resolvedTitle?: string) => Promise<{ recordedEntry: unknown, registryWarning: string | null }>,
 * }} params
 */
async function spawnAndAwaitServer({
  origin, port, miyooHomeDir, hadRunningServer, node, args, env, safeCwd,
  bootTimeoutMs, bootKillGraceMs, spawnImpl, tryRecordRecent,
}) {
  const stderrLogPath = path.join(os.tmpdir(), `miyoo-srv-boot-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.log`);
  const stderrFd = openSync(stderrLogPath, 'w+', 0o600);
  const readStderrTail = () => ignoreExpectedError(() => {
    const text = readFileSync(stderrLogPath, 'utf8').trim();
    return redactHostText(text.length > CONTROL_STDERR_TAIL_LIMIT ? text.slice(-CONTROL_STDERR_TAIL_LIMIT) : text);
  }, ['ENOENT'], '');
  let spawnFailure = '';
  /** @type {(() => void) | null} */
  let notifyEarlyExit = null;
  const earlyExitSignal = new Promise(resolve => { notifyEarlyExit = () => resolve(undefined); });
  let child;
  try {
    child = spawnImpl(node.cmd, args, { detached: true, stdio: ['ignore', 'ignore', stderrFd], env, ...(safeCwd ? { cwd: safeCwd } : {}) });
  } catch (error) {
    disposeQuietly(() => closeSync(stderrFd));
    disposeQuietly(() => ignoreExpectedError(() => unlinkSync(stderrLogPath), ['ENOENT', 'EBUSY', 'EPERM']));
    throw error;
  }
  const onError = (/** @type {unknown} */ error) => { spawnFailure = redactHostText(formatErrorMessage(error)); notifyEarlyExit?.(); };
  const onExit = (/** @type {number | null} */ code, /** @type {NodeJS.Signals | null} */ signal) => {
    if (!spawnFailure) spawnFailure = `进程提前退出（code=${code ?? 'null'}, signal=${signal ?? 'none'}）`;
    notifyEarlyExit?.();
  };
  child.once?.('error', onError);
  child.once?.('exit', onExit);
  child.unref?.();

  try {
    const deadline = performance.now() + bootTimeoutMs;
    while (performance.now() < deadline) {
      if (spawnFailure) {
        const finalCheck = await fetchServerStatus(origin, { timeoutMs: 300 });
        if (finalCheck?.ok) {
          const { registryWarning } = await tryRecordRecent();
          return { action: hadRunningServer ? 'repointed' : 'started', status: finalCheck, origin, ...(registryWarning && { registryWarning }) };
        }
        const tail = readStderrTail();
        throw new Error(`启动画布服务失败：${origin}（${spawnFailure}${tail ? `，stderr: ${tail}` : ''}）`);
      }
      const next = await fetchServerStatus(origin);
      if (next?.ok) {
        const { registryWarning } = await tryRecordRecent();
        return { action: hadRunningServer ? 'repointed' : 'started', status: next, origin, ...(registryWarning && { registryWarning }) };
      }
      if (spawnFailure) continue;
      await Promise.race([delay(50, undefined, { ref: false }), earlyExitSignal]);
    }
    await terminateUnlockedBootChild({ child, port, miyooHomeDir, killGraceMs: bootKillGraceMs });
    const tail = readStderrTail();
    throw new Error(`启动画布服务超时：${origin}${tail ? `（stderr: ${tail}）` : ''}`);
  } finally {
    child.off?.('error', onError);
    child.off?.('exit', onExit);
    disposeQuietly(() => closeSync(stderrFd));
    disposeQuietly(() => ignoreExpectedError(() => unlinkSync(stderrLogPath), ['ENOENT', 'EBUSY', 'EPERM']));
  }
}

/**
 * @param {{
 *   projectDir: string,
 *   profileDir?: string | null,
 *   slug?: string,
 *   title?: string,
 *   port: number,
 *   serverScript?: string,
 *   canvasDist?: string,
 *   expectedVersion?: string,
 *   extraEnv?: Record<string, string | undefined>,
 *   trackRecent?: boolean,
 *   pluginRoot?: string,
 *   bootTimeoutMs?: number,
 *   bootKillGraceMs?: number,
 *   spawnImpl?: typeof spawn,
 * }} options
 */
export async function ensureProjectServer({
  projectDir, profileDir, slug, title, port, serverScript, canvasDist,
  expectedVersion, extraEnv = {}, trackRecent = true, pluginRoot,
  bootTimeoutMs = 6000, bootKillGraceMs = 1500, spawnImpl = spawn,
}) {
  const origin = canvasOriginFor(port);
  const miyooHomeDir = extraEnv.MIYOO_HOME ? path.resolve(extraEnv.MIYOO_HOME) : undefined;
  const tryRecordRecent = (/** @type {string | undefined} */ resolvedSlug = slug, /** @type {string | undefined} */ resolvedTitle = title) =>
    recordRecentProjectQuietly({ trackRecent, projectDir, profileDir, slug: resolvedSlug, title: resolvedTitle, miyooHomeDir, pluginRoot });

  const matchedRecentSlug = slug ?? (trackRecent ? await findRecentSlugForProject(projectDir, miyooHomeDir) : undefined);

  const [probe, lock, hasLockFile] = await Promise.all([
    probeServerStatusWithLegacyFallback(origin, port),
    readServerLock(port, miyooHomeDir),
    lockFileExists(port, miyooHomeDir),
  ]);
  const status = probe.status;
  const versionMatches = expectedVersion === undefined || status?.version === expectedVersion;
  if (status?.ok && !probe.viaLegacyHost && statusMatchesTargetPort(status, port) && versionMatches && Array.isArray(status?.projects)) {
    const project = await registerProjectOnRunningServer({
      origin, port, miyooHomeDir, lock, projectDir, profileDir, slug: matchedRecentSlug, title,
    });
    if (project) {
      const resolvedSlug = typeof project.slug === 'string' ? project.slug : matchedRecentSlug;
      const resolvedTitle = typeof project.title === 'string' ? project.title : title;
      const { registryWarning } = await tryRecordRecent(resolvedSlug, resolvedTitle);
      const updatedStatus = await fetchServerStatus(origin) ?? status;
      return { action: 'running', status: updatedStatus, origin, project, ...(registryWarning && { registryWarning }) };
    }
  }

  let hadRunningServer = Boolean(status);
  if (status || hasLockFile) {
    const stopped = await stopRunningServer({ origin, lock, port, miyooHomeDir });
    if (!stopped) throw new Error(`端口 ${port} 上的旧画布服务未响应关闭请求`);
  } else if (await stopLegacyProbeIfPresent(origin, miyooHomeDir)) {
    hadRunningServer = true;
  }

  const serverScriptDir = serverScript ? path.dirname(path.resolve(String(serverScript))) : undefined;
  const safeCwd = resolveNeutralCwd([serverScriptDir, miyooHomeDir], { excludeDir: projectDir });
  const node = findSystemNode({ cwd: safeCwd });
  /** @type {Record<string, string | undefined>} */
  const env = buildSanitizedOrcaEnv({ ...process.env, ...extraEnv, ...node.env });
  if (!node.env.ELECTRON_RUN_AS_NODE) delete env.ELECTRON_RUN_AS_NODE;
  if (canvasDist) env.MIYOO_CANVAS_DIST = canvasDist;
  env.MIYOO_IDLE_MS ??= '300000';

  const args = [String(serverScript), '--project', projectDir, '--port', String(port), '--lock'];
  if (profileDir) args.push('--profile', profileDir);

  return spawnAndAwaitServer({
    origin, port, miyooHomeDir, hadRunningServer, node, args, env, safeCwd,
    bootTimeoutMs, bootKillGraceMs, spawnImpl, tryRecordRecent,
  });
}
