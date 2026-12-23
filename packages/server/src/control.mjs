import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { link, lstat, mkdir, readFile, readlink, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  DEFAULT_SERVER_PORT,
  RESERVED_SLUGS,
  SLUG_MAX_LENGTH,
  deriveBaseSlug,
  hasValidCanvasProject,
  isValidSlug,
  legacyLockFilePath,
  legacyProbeLockFilePath,
  lockFilePath,
  normalizeSlugSegment,
  profileDirFor,
  projectIdFor,
  recentProjectsFilePath,
  truncateSlug,
} from './project-location.mjs';
import { resolveSafeCwd } from './runtime-utils.mjs';
import { RUNTIME_VERSION } from './version.mjs';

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
    fileURLToPath(new URL('../../examples/schema-v0/', import.meta.url)),
    fileURLToPath(new URL('../../../examples/schema-v0/', import.meta.url)),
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

const execFileAsync = promisify(execFile);

const VALUE_NODE_FLAGS = new Set([
  '-r', '--require',
  '--import',
  '--loader', '--experimental-loader',
  '--env-file', '--env-file-if-optional',
  '-C', '--conditions',
  '--input-type',
  '--title',
  '--redirect-warnings',
  '--diagnostic-dir',
  '--report-dir',
  '--heapsnapshot-signal',
  '--watch-path',
  '--disable-proto',
  '--openssl-config',
  '--icu-data-dir',
  '--cpu-prof-dir', '--cpu-prof-name',
  '--heap-prof-dir', '--heap-prof-name',
  '--permission-fs-read', '--permission-fs-write',
  '--allow-fs-read', '--allow-fs-write',
]);

const ENTRY_SUFFIX_RE = /(?:^|\/)(?:packages\/server\/(?:(?:src|dist)\/)?server\.mjs|runtime\/(?:(?:current|releases\/[^/]+)\/)?server\/server\.mjs)$/;
const LEGACY_ENTRY_SUFFIX_RE = /(?:^|\/)(?:packages\/server\/(?:(?:src|dist)\/)?server\.mjs|runtime\/(?:(?:current|releases\/[^/]+)\/)?server\/server\.mjs|server\/probe-server\.mjs)$/;

function normalizeSlashes(value) {
  return value.replaceAll('\\', '/');
}

function isExistingFileSync(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isNonScriptNodeFlag(tok) {
  if (/^--(?:eval|print|check|help|version|interactive)(?:=|$)/.test(tok)) return true;
  if (tok.startsWith('-') && !tok.startsWith('--') && /[epchvi]/.test(tok.slice(1))) return true;
  return false;
}

function isNodeExecutable(execPath, envText = '') {
  if (!execPath) return false;
  const base = path.basename(execPath).toLowerCase();
  if (base === 'node' || base === 'node.exe') return true;
  const hasElectronRunAsNode = typeof envText === 'string' &&
    /(?:^|[\s\0])ELECTRON_RUN_AS_NODE=(?:1|true)(?:$|[\s\0])/i.test(envText);
  if (!hasElectronRunAsNode) return false;
  return Boolean(process.versions.electron && execPath === process.execPath) ||
    /electron|orca|\.app\/Contents\//i.test(normalizeSlashes(execPath));
}

function matchesKnownEntry(scriptPath, allowLegacyProbe) {
  const re = allowLegacyProbe ? LEGACY_ENTRY_SUFFIX_RE : ENTRY_SUFFIX_RE;
  return re.test(normalizeSlashes(scriptPath));
}

function scriptFromArgv(argv) {
  for (let i = 1; i < argv.length; i++) {
    const tok = argv[i];
    if (!tok) continue;
    if (tok === '--') return argv[i + 1] ?? null;
    if (tok === '-') return null;
    if (tok.startsWith('-')) {
      if (isNonScriptNodeFlag(tok)) return null;
      if (!tok.includes('=') && VALUE_NODE_FLAGS.has(tok)) i++;
      continue;
    }
    return tok;
  }
  return null;
}

function restAfterExecPath(argsLine, execPath) {
  if (!argsLine) return '';
  if (execPath && argsLine === execPath) return '';
  if (execPath && argsLine.startsWith(execPath + ' ')) {
    return argsLine.slice(execPath.length + 1).trimStart();
  }
  const base = execPath ? path.basename(execPath) : '';
  if (base && argsLine.startsWith(base + ' ')) {
    return argsLine.slice(base.length + 1).trimStart();
  }
  const firstSpace = argsLine.search(/\s/);
  return firstSpace === -1 ? '' : argsLine.slice(firstSpace + 1).trimStart();
}

function scriptRemainderFromArgsLine(argsLine, execPath) {
  let rest = restAfterExecPath(argsLine, execPath);
  while (rest.length > 0) {
    if (!rest.startsWith('-')) return rest;
    const spaceIdx = rest.search(/\s/);
    const tok = spaceIdx === -1 ? rest : rest.slice(0, spaceIdx);
    if (tok === '--') {
      return spaceIdx === -1 ? '' : rest.slice(spaceIdx + 1).trimStart();
    }
    if (tok === '-' || isNonScriptNodeFlag(tok)) return '';
    rest = spaceIdx === -1 ? '' : rest.slice(spaceIdx + 1).trimStart();
    if (!tok.includes('=') && VALUE_NODE_FLAGS.has(tok)) {
      const valSpace = rest.search(/\s/);
      rest = valSpace === -1 ? '' : rest.slice(valSpace + 1).trimStart();
    }
  }
  return '';
}

export function matchCanvasServerCommand({ execPath, argsLine, argv, envText = '', allowLegacyProbe = false }) {
  const binary = execPath || argv?.[0] || '';
  if (!isNodeExecutable(binary, envText)) return false;

  if (Array.isArray(argv) && argv.length > 1) {
    const script = scriptFromArgv(argv);
    return Boolean(script && matchesKnownEntry(script, allowLegacyProbe));
  }

  if (typeof argsLine !== 'string' || !argsLine.trim()) return false;
  const remainder = scriptRemainderFromArgsLine(argsLine.trim(), binary);
  if (!remainder) return false;

  const firstTok = remainder.split(/\s+/, 1)[0];
  if (matchesKnownEntry(firstTok, allowLegacyProbe)) return true;

  // 若脚本路径自身含空格（例如 macOS 的 Application Support 目录），仅在磁盘上确认为真实文件时才采信。
  const suffixFinder = allowLegacyProbe
    ? /(?:server\.mjs|probe-server\.mjs)(?=\s|$)/g
    : /server\.mjs(?=\s|$)/g;
  for (const match of remainder.matchAll(suffixFinder)) {
    const candidate = remainder.slice(0, match.index + match[0].length);
    if (matchesKnownEntry(candidate, allowLegacyProbe) && isExistingFileSync(candidate)) {
      return true;
    }
  }
  return false;
}

export function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

export function findSystemNode() {
  if (!process.versions.electron) {
    return { cmd: process.execPath, env: {}, how: 'execPath' };
  }
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of [...dirs, '/usr/local/bin', '/opt/homebrew/bin']) {
    const candidate = path.join(dir, 'node');
    try {
      accessSync(candidate, constants.X_OK);
      return { cmd: candidate, env: {}, how: `PATH:${dir}` };
    } catch { /* 尝试下一个目录。 */ }
  }
  return { cmd: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' }, how: 'execPath+ELECTRON_RUN_AS_NODE' };
}

export function portFromOrigin(origin, fallback = DEFAULT_SERVER_PORT) {
  if (!origin) return fallback;
  try {
    return Number(new URL(origin).port) || fallback;
  } catch {
    return fallback;
  }
}

export async function lockFileExists(port = DEFAULT_SERVER_PORT, miyooHomeDir) {
  try {
    await lstat(lockFilePath(port, miyooHomeDir));
    return true;
  } catch {
    return false;
  }
}

export async function readServerLock(port = DEFAULT_SERVER_PORT, miyooHomeDir) {
  try {
    return JSON.parse(await readFile(lockFilePath(port, miyooHomeDir), 'utf8'));
  } catch {
    return null;
  }
}

export async function readLegacyServerLock(miyooHomeDir) {
  try {
    return JSON.parse(await readFile(legacyLockFilePath(miyooHomeDir), 'utf8'));
  } catch {
    return null;
  }
}

export function localRequest(origin, pathname, { method = 'GET', headers = {}, body, hostHeader, timeoutMs = 1500 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let parsed;
    try {
      parsed = new URL(pathname, origin);
    } catch {
      return finish(null);
    }
    const connectHost = parsed.hostname === 'localhost' || parsed.hostname.endsWith('.localhost') ? '127.0.0.1' : parsed.hostname;
    const payload = body === undefined || typeof body === 'string' || Buffer.isBuffer(body)
      ? body
      : JSON.stringify(body);
    const reqHeaders = { Host: hostHeader ?? parsed.host, ...headers };
    if (payload !== undefined && !Object.keys(reqHeaders).some(k => k.toLowerCase() === 'content-type')) {
      reqHeaders['Content-Type'] = 'application/json';
    }
    const req = http.request({
      agent: false,
      host: connectHost,
      port: Number(parsed.port) || 80,
      path: parsed.pathname + parsed.search,
      method,
      headers: reqHeaders,
    }, (res) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON 响应。 */ }
        finish({ status: res.statusCode, json, text });
      });
    });
    req.setTimeout(timeoutMs, () => { req.destroy(); finish(null); });
    req.on('error', () => finish(null));
    req.end(payload);
  });
}

export async function fetchServerStatus(origin, { timeoutMs = 1500 } = {}) {
  const res = await localRequest(origin, '/api/status', { timeoutMs });
  return res?.status === 200 ? res.json : null;
}

export async function isCanvasServerPid(pid, { allowLegacyProbe = false } = {}) {
  if (!pidAlive(pid)) return false;

  if (process.platform === 'linux') {
    try {
      const rawCmdline = await readFile(`/proc/${pid}/cmdline`);
      const argv = rawCmdline.toString('utf8').split('\0');
      if (argv.length && argv.at(-1) === '') argv.pop();
      const rawEnv = await readFile(`/proc/${pid}/environ`, 'utf8').catch(() => '');
      return matchCanvasServerCommand({ execPath: argv[0], argv, envText: rawEnv, allowLegacyProbe });
    } catch { /* 回退到 ps。 */ }
  }

  if (process.platform === 'win32') {
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-Command', `Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" | Select-Object ExecutablePath,CommandLine | ConvertTo-Json -Compress`],
        { timeout: 3000 },
      );
      const info = JSON.parse(stdout || 'null');
      if (!info?.CommandLine) return false;
      return matchCanvasServerCommand({ execPath: info.ExecutablePath, argsLine: info.CommandLine, allowLegacyProbe });
    } catch {
      return false;
    }
  }

  try {
    const [{ stdout: commOut }, { stdout: argsOut }] = await Promise.all([
      execFileAsync('ps', ['-ww', '-p', String(pid), '-o', 'comm='], { timeout: 2000 }),
      execFileAsync('ps', ['-ww', '-p', String(pid), '-o', 'args='], { timeout: 2000 }),
    ]);
    const execPath = commOut.trim();
    const argsLine = argsOut.trim();
    if (!execPath || !argsLine) return false;

    let envText = '';
    const base = path.basename(execPath).toLowerCase();
    if (base !== 'node' && base !== 'node.exe') {
      const envOut = await execFileAsync('ps', ['-ww', '-E', '-p', String(pid), '-o', 'command='], { timeout: 2000 })
        .then(res => res.stdout.trim())
        .catch(() => '');
      if (envOut.startsWith(argsLine)) {
        envText = envOut.slice(argsLine.length);
      }
    }
    return matchCanvasServerCommand({ execPath, argsLine, envText, allowLegacyProbe });
  } catch {
    return false;
  }
}

export const CANVAS_HOSTNAME = 'miyoo.localhost';
// 一次性过渡路径：旧版画布服务仅认旧主机名，升级期间读状态与关闭时先探 miyoo.localhost，
// 得不到有效 /api/status 时再回退到旧主机名试一次。移除条件：旧版服务已不存在后删除。
export const LEGACY_CANVAS_HOSTNAME = 'canvas.localhost';

export function canvasOriginFor(port, hostname = CANVAS_HOSTNAME) {
  return `http://${hostname}:${port}`;
}

function isValidStatusPayload(status) {
  return Boolean(status?.ok && Number.isSafeInteger(status.pid));
}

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
    console.error(`[miyoo-control] 通过旧主机名路径(${LEGACY_CANVAS_HOSTNAME})探测到旧版画布服务: port=${port}, pid=${legacyStatus.pid}`);
    return { status: legacyStatus, origin: legacyOrigin, viaLegacyHost: true };
  }
  return { status: primaryStatus ?? legacyStatus, origin: primaryOrigin, viaLegacyHost: false };
}

export async function verifyLockHolder(lock, port, { timeoutMs = 1000 } = {}) {
  if (!lock || typeof lock !== 'object' || !Number.isSafeInteger(lock.pid) || lock.pid <= 0) {
    return { valid: false, status: null, reason: '锁记录缺少有效 pid' };
  }
  if (lock.port !== undefined && lock.port !== port) {
    return { valid: false, status: null, reason: `锁记录端口(${lock.port})与目标端口(${port})不匹配` };
  }
  if (!pidAlive(lock.pid)) {
    return { valid: false, status: null, reason: `进程 ${lock.pid} 已退出` };
  }
  if (!(await isCanvasServerPid(lock.pid))) {
    return { valid: false, status: null, reason: `进程 ${lock.pid} 不是画布服务` };
  }
  const origin = canvasOriginFor(port);
  const { status, viaLegacyHost } = await probeServerStatusWithLegacyFallback(origin, port, { timeoutMs });
  if (!status?.ok || status.pid !== lock.pid || !statusMatchesTargetPort(status, port)) {
    return {
      valid: false,
      status,
      reason: `端口 ${port} 的 /api/status 返回 pid(${status?.pid ?? '无响应'})、port(${status?.port ?? '缺失'}) 与锁记录(pid=${lock.pid}, port=${port}) 不一致`,
    };
  }
  return { valid: true, status, reason: viaLegacyHost ? '锁持有者与旧主机名路径端口状态一致' : '锁持有者与端口状态一致' };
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

const PLUGIN_EXAMPLE_PATH_RE = /(?:^|\/)plugins\/zhoujieh\.miyoo-ux-canvas\/[^/]+\/(?:examples|assets\/starter-project)(?:\/|$)/i;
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
      return parsed?.id === 'miyoo-ux-canvas';
    } catch {
      return false;
    }
  }

  if (baseName !== BUNDLED_EXAMPLE_SUBDIR) return false;
  if (parentName !== 'examples') return false;
  const pluginDir = path.dirname(parentDir);
  if (pluginDir === parentDir) return false;
  // 排除源码仓库 checkout，避免用户在仓库 examples/ 下放置的自建项目被误判。
  if (await lstat(path.join(pluginDir, '.git')).catch(() => null)) return false;
  try {
    const parsed = JSON.parse(await readFile(path.join(pluginDir, 'orca-plugin.json'), 'utf8'));
    return parsed?.id === 'miyoo-ux-canvas';
  } catch {
    return false;
  }
}

export { hasValidCanvasProject };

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
    // 另一个进程正在回收同一把旧锁；若回收者自身也已过期，允许回收 guard。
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
      if (await reclaimStaleLock(lockFile)) {
        continue;
      }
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
  if (matchedSlug && isValidSlug(matchedSlug) && !taken.has(matchedSlug)) {
    return matchedSlug;
  }
  if (profileSlug && isValidSlug(profileSlug) && !taken.has(profileSlug)) {
    return profileSlug;
  }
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

/**
 * 读取持久化多项目登记表（兼容 #40 无 slug 的旧记录）。
 */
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

/**
 * 清理登记表中指向任意版本插件自带示例的条目，保留真实项目（含暂时不可用的缺失目录，防止外接盘未挂载时丢失 slug/title）。
 */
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
      if (await isBuiltinExampleProject(item.projectDir, { pluginRoot })) {
        removed.push(item);
      } else {
        kept.push(item);
      }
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

/**
 * 将项目登记并置顶写入持久化多项目登记表（跨进程加锁读合并，跳过插件自带示例）。
 */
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

    // 为 #40 遗留的无 slug 旧条目补全并固化短名，防止与服务端内存分配分叉。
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

function statusMatchesTargetPort(status, targetPort) {
  if (!status || typeof status !== 'object') return false;
  return status.port === targetPort;
}

export async function stopLegacyProbeIfPresent(origin, miyooHomeDir) {
  const port = portFromOrigin(origin);
  const legacyLockPath = legacyProbeLockFilePath(miyooHomeDir);
  const legacyLockStat = await lstat(legacyLockPath).catch(() => null);
  const legacyLock = legacyLockStat ? await readFile(legacyLockPath, 'utf8').then(JSON.parse).catch(() => null) : null;

  if (legacyLock?.port !== undefined && legacyLock.port !== port) {
    return false;
  }

  const [legacyRes, apiStatus] = await Promise.all([
    localRequest(origin, '/status', { hostHeader: `127.0.0.1:${port}` }),
    fetchServerStatus(origin),
  ]);
  const statusPayload = legacyRes?.status === 200 && Number.isSafeInteger(legacyRes.json?.pid)
    ? legacyRes.json
    : (apiStatus?.ok && Number.isSafeInteger(apiStatus.pid) ? apiStatus : null);
  const portPid = statusPayload?.pid ?? null;

  if (!portPid) {
    if (legacyLockStat && (legacyLock?.port === port || (legacyLock?.port === undefined && port === DEFAULT_SERVER_PORT) || !legacyLock || !pidAlive(legacyLock?.pid))) {
      console.error(`[miyoo-control] 清理失效旧探针锁: port=${port}, lockPid=${legacyLock?.pid ?? 'none'}, 依据=端口状态无响应且不执行 kill`);
      await unlink(legacyLockPath).catch(() => {});
    }
    return false;
  }

  if (!statusMatchesTargetPort(statusPayload, port)) {
    console.error(`[miyoo-control] 拒绝终止旧探针服务: pid=${portPid}, port=${port}, 依据=状态端口(${statusPayload?.port ?? '缺失'}) 与目标端口不一致`);
    return false;
  }

  if (!Number.isSafeInteger(legacyLock?.pid) || legacyLock.pid !== portPid) {
    console.error(`[miyoo-control] 旧探针锁 PID(${legacyLock?.pid ?? 'none'}) 与端口 ${port} 状态 PID(${portPid}) 不一致，跳过终止`);
    if (legacyLockStat && (legacyLock?.port === port || (legacyLock?.port === undefined && port === DEFAULT_SERVER_PORT) || !legacyLock || !pidAlive(legacyLock?.pid))) {
      await unlink(legacyLockPath).catch(() => {});
    }
    return false;
  }

  if (!(await isCanvasServerPid(portPid, { allowLegacyProbe: true }))) {
    console.error(`[miyoo-control] 拒绝终止非画布服务进程: pid=${portPid}, port=${port}, 依据=isCanvasServerPid 为假`);
    if (legacyLockStat) await unlink(legacyLockPath).catch(() => {});
    return false;
  }

  console.error(`[miyoo-control] 发送 SIGTERM 终止旧探针服务: pid=${portPid}, port=${port}, 依据=isCanvasServerPid 为真且端口状态返回同一 pid`);
  try { process.kill(portPid, 'SIGTERM'); } catch { /* 已退出。 */ }
  const deadline = performance.now() + 2500;
  while (performance.now() < deadline) {
    const stillAlive = pidAlive(portPid);
    const stillServing = Boolean(await localRequest(origin, '/status', { hostHeader: `127.0.0.1:${port}` })) || Boolean(await fetchServerStatus(origin));
    if (!stillAlive && !stillServing) {
      await unlink(legacyLockPath).catch(() => {});
      return true;
    }
    await delay(50);
  }
  if (!pidAlive(portPid)) {
    await unlink(legacyLockPath).catch(() => {});
    return true;
  }
  return false;
}

export async function stopRunningServer({ origin, lock, port: explicitPort, miyooHomeDir } = {}) {
  const port = explicitPort ?? (origin ? portFromOrigin(origin) : (Number.isInteger(lock?.port) ? lock.port : DEFAULT_SERVER_PORT));
  const primaryOrigin = origin ?? canvasOriginFor(port);
  let currentLock = lock && (lock.port === undefined || lock.port === port) ? lock : await readServerLock(port, miyooHomeDir);
  let probe = await probeServerStatusWithLegacyFallback(primaryOrigin, port);
  let status = probe.status;
  let targetOrigin = probe.origin;

  // 兼容旧 server.lock：只读其控制令牌辅助优雅退出，不作为强杀依据。
  let shutdownToken = currentLock?.token;
  if (!shutdownToken && status?.ok) {
    const legacy = await readLegacyServerLock(miyooHomeDir);
    if (legacy?.pid === status.pid && (legacy.port === undefined || legacy.port === port)) {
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
    if (await waitForStop({ origin: targetOrigin, port, pid: status.pid, timeoutMs: 2500, miyooHomeDir })) {
      return true;
    }
    probe = await probeServerStatusWithLegacyFallback(primaryOrigin, port);
    status = probe.status;
    targetOrigin = probe.origin;
  }

  if (status?.ok && Number.isSafeInteger(status.pid)) {
    if (!statusMatchesTargetPort(status, port)) {
      console.error(`[miyoo-control] 拒绝终止进程: pid=${status.pid}, port=${port}, 依据=/api/status 返回端口(${status.port ?? '缺失'}) 与目标端口不一致`);
    } else {
      const targetPid = status.pid;
      if (await isCanvasServerPid(targetPid)) {
        const hostLabel = probe.viaLegacyHost ? `旧主机名路径(${LEGACY_CANVAS_HOSTNAME})` : '当前主机名';
        console.error(`[miyoo-control] 发送 SIGTERM 终止画布服务(${hostLabel}): pid=${targetPid}, port=${port}, 依据=isCanvasServerPid 为真且 /api/status 返回同一 pid 与端口`);
        try { process.kill(targetPid, 'SIGTERM'); } catch { /* 已退出。 */ }
        if (await waitForStop({ origin: targetOrigin, port, pid: targetPid, timeoutMs: 2500, miyooHomeDir })) {
          return true;
        }
        if (!pidAlive(targetPid) && !(await fetchServerStatus(targetOrigin))) {
          await unlink(lockFilePath(port, miyooHomeDir)).catch(() => {});
        }
      } else {
        console.error(`[miyoo-control] 拒绝终止进程: pid=${targetPid}, port=${port}, 依据=isCanvasServerPid 为假`);
      }
    }
  } else if (currentLock?.pid || await lockFileExists(port, miyooHomeDir)) {
    console.error(`[miyoo-control] 跳过 kill 并按失效锁处理: lockPid=${currentLock?.pid ?? 'none'}, port=${port}, 依据=未获取到匹配的 /api/status 第二证据`);
  }

  if (!(await fetchServerStatus(targetOrigin))) {
    if (await lockFileExists(port, miyooHomeDir)) {
      await unlink(lockFilePath(port, miyooHomeDir)).catch(() => {});
    }
  }

  return !(await fetchServerStatus(targetOrigin)) && !(await lockFileExists(port, miyooHomeDir));
}

export async function ensureProjectServer({
  projectDir,
  profileDir,
  slug,
  title,
  port,
  serverScript,
  canvasDist,
  expectedVersion = RUNTIME_VERSION,
  extraEnv = {},
  trackRecent = true,
  pluginRoot,
}) {
  const origin = canvasOriginFor(port);
  const miyooHomeDir = extraEnv.MIYOO_HOME ? path.resolve(extraEnv.MIYOO_HOME) : undefined;
  let recordedEntry = null;
  let registryWarning = null;
  if (trackRecent && await hasValidCanvasProject(projectDir)) {
    try {
      recordedEntry = await recordRecentProject({
        projectDir,
        profileDir: profileDir ?? null,
        slug,
        title,
        miyooHomeDir,
        pluginRoot,
      });
    } catch (error) {
      if (error?.code === 'SLUG_CONFLICT') throw error;
      registryWarning = error?.message || String(error);
      console.error(`[miyoo-control] 写入项目登记表失败，已降级为仅内存登记: ${registryWarning}`);
    }
  }

  const [probe, lock, hasLockFile] = await Promise.all([
    probeServerStatusWithLegacyFallback(origin, port),
    readServerLock(port, miyooHomeDir),
    lockFileExists(port, miyooHomeDir),
  ]);
  const status = probe.status;
  const supportsMultiProject = Array.isArray(status?.projects);
  if (status?.ok && !probe.viaLegacyHost &&
      statusMatchesTargetPort(status, port) &&
      status.version === expectedVersion &&
      supportsMultiProject) {
    const regHeaders = lock?.token ? { 'X-Miyoo-Control-Token': lock.token } : {};
    const regRes = await localRequest(origin, '/api/projects/register', {
      method: 'POST',
      headers: regHeaders,
      body: {
        projectDir,
        profileDir: profileDir ?? null,
        slug: recordedEntry?.slug ?? slug,
        title: recordedEntry?.title ?? title,
      },
      timeoutMs: 2500,
    });
    if (!regRes || regRes.status < 200 || regRes.status >= 300 || !regRes.json?.ok) {
      const reason = regRes?.json?.message || (regRes ? `HTTP ${regRes.status}` : '服务无响应');
      throw new Error(`向画布服务登记项目失败：${reason}`);
    }
    const updatedStatus = await fetchServerStatus(origin) ?? status;
    return {
      action: 'running',
      status: updatedStatus,
      origin,
      project: regRes.json.project,
      ...(registryWarning && { registryWarning }),
    };
  }

  let hadRunningServer = Boolean(status);
  if (status || hasLockFile) {
    const stopped = await stopRunningServer({ origin, lock, port, miyooHomeDir });
    if (!stopped) {
      throw new Error(`端口 ${port} 上的旧画布服务未响应关闭请求`);
    }
  } else if (await stopLegacyProbeIfPresent(origin, miyooHomeDir)) {
    hadRunningServer = true;
  }

  const node = findSystemNode();
  const env = { ...process.env, ...extraEnv, ...node.env };
  if (!node.env.ELECTRON_RUN_AS_NODE) delete env.ELECTRON_RUN_AS_NODE;
  if (canvasDist) env.MIYOO_CANVAS_DIST = canvasDist;
  env.MIYOO_IDLE_MS ??= '300000';

  const args = [serverScript, '--project', projectDir, '--port', String(port), '--lock'];
  if (profileDir) args.push('--profile', profileDir);

  const safeCwd = resolveSafeCwd(projectDir);
  const child = spawn(node.cmd, args, { detached: true, stdio: 'ignore', env, ...(safeCwd ? { cwd: safeCwd } : {}) });
  child.unref();

  const deadline = performance.now() + 6000;
  while (performance.now() < deadline) {
    const next = await fetchServerStatus(origin);
    if (next?.ok) {
      return {
        action: hadRunningServer ? 'repointed' : 'started',
        status: next,
        origin,
        ...(registryWarning && { registryWarning }),
      };
    }
    await delay(50);
  }
  throw new Error('启动画布服务超时：' + origin);
}
