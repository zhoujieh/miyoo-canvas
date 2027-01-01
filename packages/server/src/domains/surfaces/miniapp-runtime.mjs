// @ts-check
import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { read, SCHEMA_VERSION, validateDocument } from '@miyoo/schema';
import { disposeQuietly, formatErrorMessage, ignoreExpectedError, isExpectedErrorCode } from '@miyoo/schema/errors';
import {
  MINIAPP_LOCAL_SERVICE_ID, MINIAPP_RUNTIME_MARKER, MINIAPP_RUNTIME_PACKAGE, MINIAPP_RUNTIME_VERSION,
  NO_LOGIN_SETUP_FILENAME, buildMiniappBoardPath, inspectMiniappProject, isMiniappRuntimeInstalled,
  resolveMiniappRuntimePaths, resolveSafeMiniappProjectRoot,
} from './miniapp-sandbox.mjs';
import { isValidSlug, profileDirFor, projectIdFor, within } from '../kernel/project-location.mjs';
import { redactHeadersAndSecrets } from '../security-public/public-redaction.mjs';
import { isPlainObject } from '../kernel/runtime-utils.mjs';
import { patch, write } from '../storage/schema-backup.mjs';
import { TRUST_DOMAINS, enforceZeroTrustRoute } from '../security-public/security-gateway.mjs';

const FS_MISSING_CODES = ['ENOENT', 'ENOTDIR'];
const logUnexpected = (/** @type {string} */ label, /** @type {unknown} */ error) => {
  console.error(`[miyoo-miniapp-runtime] ${label}: ${redactHeadersAndSecrets(formatErrorMessage(error))}`);
};

export {
  MINIAPP_LOCAL_SERVICE_ID, MINIAPP_RUNTIME_MARKER, MINIAPP_RUNTIME_PACKAGE, MINIAPP_RUNTIME_VERSION,
  NO_LOGIN_SETUP_FILENAME, buildMiniappBoardPath, inspectMiniappProject, isMiniappRuntimeInstalled, resolveMiniappRuntimePaths,
};

export const DEFAULT_MINIAPP_IDLE_MS = 15 * 60 * 1000;
const SERVICE_ID_RE = /^(?!xn-)[a-z0-9]+(?:-[a-z0-9]+)*$/;
const RESERVED_SERVICE_IDS = new Set(['canvas', 'www', 'api', 'miyoo']);
const MAX_STDERR_LINES = 24;
const MAX_STDERR_BYTES = 4096;
const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
const DEFAULT_INSTALL_TIMEOUT_MS = 180_000;
const DEFAULT_STOP_GRACE_MS = 3_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 5_000;
const DEFAULT_DEVICE_PROFILE = Object.freeze({
  model: 'iPhone 15 Pro', screenWidth: 393, screenHeight: 852, pixelRatio: 3,
  statusBarHeight: 59, safeAreaBottom: 34, system: 'iOS 17.0', platform: 'ios',
});
/** @type {Set<any>} */
const activeMiniappChildren = new Set();
let miniappExitHookInstalled = false;

const NO_LOGIN_SETUP_SOURCE = `import { defineSetup } from '@open-wxa/wxa-runner-core/setup';
const rejectUnauthenticated = api => () => { throw new Error('MiYoo 零侵入本地预览未连接微信登录态，已拒绝调用 ' + api + '（禁止伪造凭证）'); };
export default defineSetup({
  mock: {
    login: rejectUnauthenticated('wx.login'), checkSession: rejectUnauthenticated('wx.checkSession'),
    getPhoneNumber: rejectUnauthenticated('wx.getPhoneNumber'), getUserProfile: rejectUnauthenticated('wx.getUserProfile'),
    getUserInfo: rejectUnauthenticated('wx.getUserInfo'),
  },
});
`;

const WORKER_SCRIPT = `
import { pathToFileURL } from 'node:url';
const config = JSON.parse(process.argv[1] || '{}');
const { DevServer } = await import(pathToFileURL(config.entryFile).href);
const server = new DevServer({
  projectPath: config.projectPath, host: '127.0.0.1', port: Number.isInteger(config.port) && config.port >= 0 ? config.port : 0,
  watch: config.watch !== false, devtoolsLogin: false, setup: config.setupFile, ...(config.device ? { device: config.device } : {}),
  logger: {
    log: (...a) => process.stderr.write(a.map(String).join(' ') + '\\n'),
    warn: (...a) => process.stderr.write('[warn] ' + a.map(String).join(' ') + '\\n'),
    error: (...a) => process.stderr.write('[error] ' + a.map(String).join(' ') + '\\n'),
  },
});
let closing = false;
const shutdown = async () => {
  if (closing) return;
  closing = true;
  try { await server.close(); } catch (err) { process.stderr.write('[close-error] ' + (err?.message || String(err)) + '\\n'); }
  process.exit(0);
};
process.once('SIGTERM', () => { void shutdown(); });
process.once('SIGINT', () => { void shutdown(); });
try {
  const url = await server.start();
  const parsed = new URL(url);
  const pages = server.project.allPages(server.project.readAppJson());
  process.stdout.write(JSON.stringify({ type: 'ready', url, port: Number(parsed.port), appId: server.project.appid || null, baseLibVersion: server.baseLib?.version || null, pages }) + '\\n');
} catch (err) {
  process.stderr.write((err?.stack || err?.message || String(err)) + '\\n');
  process.exit(1);
}
`;

const tailBuffer = (/** @type {string[]} */ lines, maxBytes = MAX_STDERR_BYTES) => {
  const joined = lines.join('\n').trim();
  return joined.length <= maxBytes ? joined : joined.slice(joined.length - maxBytes);
};
const appendLines = (/** @type {string[]} */ target, /** @type {any} */ chunk) => {
  for (const line of String(chunk ?? '').split(/\r?\n/)) {
    if (!line) continue;
    target.push(line);
    if (target.length > MAX_STDERR_LINES) target.shift();
  }
};
const sanitizeServiceId = (/** @type {unknown} */ raw) => {
  const id = typeof raw === 'string' && raw.trim() ? raw.trim().toLowerCase() : MINIAPP_LOCAL_SERVICE_ID;
  if (!SERVICE_ID_RE.test(id) || id.length < 2 || id.length > 30 || RESERVED_SERVICE_IDS.has(id)) {
    throw new Error(`非法的小程序服务 ID：${id}`);
  }
  return id;
};
/** @returns {Promise<any>} */
async function readJsonOptional(/** @type {string} */ filePath) {
  return ignoreExpectedError(async () => JSON.parse(await readFile(filePath, 'utf8')), ['ENOENT'], null);
}
async function assertNoSymlinkDir(/** @type {string} */ targetPath, /** @type {string} */ label) {
  const stat = await ignoreExpectedError(() => lstat(targetPath), ['ENOENT'], null);
  if (!stat) return null;
  if (stat.isSymbolicLink()) throw new Error(`${label} 不得为符号链接：${targetPath}`);
  if (!stat.isDirectory()) throw new Error(`${label} 必须是普通目录：${targetPath}`);
  return stat;
}
async function assertManagedCacheDir(/** @type {any} */ paths) {
  await assertNoSymlinkDir(paths.rootDir, '小程序运行时根目录');
  const existing = await assertNoSymlinkDir(paths.versionDir, '小程序运行时版本目录');
  if (!existing) return { managed: false, exists: false };
  if (!within(await realpath(paths.rootDir), await realpath(paths.versionDir))) throw new Error('小程序运行时版本目录越界');
  let marker = null;
  try { marker = await readJsonOptional(paths.markerFile); }
  catch (error) { if (error instanceof SyntaxError) logUnexpected('运行时标记 JSON 损坏', error); else throw error; }
  if (marker?.managedBy === 'miyoo-canvas' && marker.package === MINIAPP_RUNTIME_PACKAGE && marker.version === paths.version) {
    return { managed: true, exists: true, marker };
  }
  const entries = await ignoreExpectedError(() => readdir(paths.versionDir), FS_MISSING_CODES, []);
  if (entries.length > 0) throw new Error(`检测到非 MiYoo 托管目录，拒绝覆盖：${paths.versionDir}`);
  return { managed: false, exists: true };
}
async function ensureManagedDirReady(/** @type {any} */ paths) {
  await assertNoSymlinkDir(paths.rootDir, '小程序运行时根目录');
  await mkdir(paths.rootDir, { recursive: true });
  await assertManagedCacheDir(paths);
  await mkdir(paths.versionDir, { recursive: true });
  if (!within(await realpath(paths.rootDir), await realpath(paths.versionDir))) throw new Error('小程序运行时版本目录越界');
}
async function writeRuntimeMarker(/** @type {any} */ paths) {
  await writeFile(paths.setupFile, NO_LOGIN_SETUP_SOURCE, 'utf8');
  const marker = { managedBy: 'miyoo-canvas', package: MINIAPP_RUNTIME_PACKAGE, version: paths.version, installedAt: new Date().toISOString() };
  await writeFile(paths.markerFile, JSON.stringify(marker, null, 2) + '\n', 'utf8');
  return marker;
}
/** @param {{ paths: any, spawnImpl?: any, timeoutMs?: number }} params */
async function defaultInstallRuntime({ paths, spawnImpl = nodeSpawn, timeoutMs = DEFAULT_INSTALL_TIMEOUT_MS }) {
  await ensureManagedDirReady(paths);
  await writeFile(paths.packageJsonFile, JSON.stringify({ name: 'miyoo-miniapp-runtime', private: true, type: 'module', dependencies: { [MINIAPP_RUNTIME_PACKAGE]: paths.version } }, null, 2) + '\n', 'utf8');
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const args = ['install', '--no-audit', '--no-fund', '--progress=false', '--save-exact', `${MINIAPP_RUNTIME_PACKAGE}@${paths.version}`];
  await new Promise((resolve, reject) => {
    const stderrLines = /** @type {string[]} */ ([]), stdoutLines = /** @type {string[]} */ ([]);
    let settled = false;
    const finish = (/** @type {unknown} */ err = null) => { if (!settled) { settled = true; clearTimeout(timer); if (err) reject(err); else resolve(undefined); } };
    const child = spawnImpl(npmCmd, args, { cwd: paths.versionDir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const timer = setTimeout(() => {
      disposeQuietly(() => child.kill('SIGTERM'), err => { if (!isExpectedErrorCode(err, ['ESRCH'])) logUnexpected('终止超时 npm 进程失败', err); });
      const detail = redactHeadersAndSecrets(tailBuffer(stderrLines.length ? stderrLines : stdoutLines));
      finish(new Error(`安装 ${MINIAPP_RUNTIME_PACKAGE}@${paths.version} 超时${detail ? `：${detail}` : ''}`));
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', (/** @type {any} */ chunk) => appendLines(stdoutLines, chunk));
    child.stderr?.on('data', (/** @type {any} */ chunk) => appendLines(stderrLines, chunk));
    child.once('error', (/** @type {unknown} */ error) => finish(new Error(`启动 npm 安装失败：${redactHeadersAndSecrets(formatErrorMessage(error))}`)));
    child.once('exit', (/** @type {any} */ code, /** @type {any} */ signal) => {
      if (code === 0) return finish();
      const detail = redactHeadersAndSecrets(tailBuffer(stderrLines.length ? stderrLines : stdoutLines));
      finish(new Error(`安装 ${MINIAPP_RUNTIME_PACKAGE}@${paths.version} 失败（code=${code ?? 'null'} signal=${signal ?? 'none'}）${detail ? `：${detail}` : ''}`));
    });
  });
  if (!existsSync(paths.entryFile)) throw new Error(`安装完成但缺少运行时入口文件：${paths.entryFile}`);
  return writeRuntimeMarker(paths);
}

/**
 * 将本地小程序活页地址登记或更新至项目 `profile.json` 的服务列表（保留其余全部配置）。
 */
/** @param {{ projectDir?: string, profileDir?: string | null, miyooHomeDir?: string | null, slug?: string | null, serviceId?: string, origin?: string, label?: string }} [params] */
export async function upsertMiniappLocalService({
  projectDir = '', profileDir = null, miyooHomeDir = null, slug = null,
  serviceId = MINIAPP_LOCAL_SERVICE_ID, origin, label = '小程序本地活页',
} = {}) {
  const safeId = sanitizeServiceId(serviceId);
  const parsedOrigin = URL.parse(String(origin ?? ''));
  if (!parsedOrigin || parsedOrigin.protocol !== 'http:' || parsedOrigin.origin !== origin
    || !['127.0.0.1', 'localhost'].includes(parsedOrigin.hostname) || !parsedOrigin.port) {
    throw new Error(`非法的本地小程序服务 origin：${origin}`);
  }
  const projectReal = await realpath(projectDir);
  const projectId = projectIdFor(projectReal);
  const target = profileDir ? path.resolve(profileDir) : profileDirFor(projectId, /** @type {string | undefined} */ (miyooHomeDir));
  let probe = target;
  while (true) {
    const stat = await ignoreExpectedError(() => lstat(probe), ['ENOENT'], null);
    if (stat) {
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`profileDir 及其祖先路径必须是普通目录：${probe}`);
      break;
    }
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  await mkdir(target, { recursive: true });
  const profileReal = await realpath(target);
  const profileFile = path.join(profileReal, 'profile.json');
  const existing = await ignoreExpectedError(() => read(profileFile), ['ENOENT', 'FILE_MISSING'], null);
  let saved, reused = false;
  if (existing) {
    saved = await patch(profileFile, draft => {
      draft.services ??= [];
      const idx = draft.services.findIndex((/** @type {any} */ item) => item?.id === safeId);
      if (idx >= 0) { reused = true; draft.services[idx] = { ...draft.services[idx], id: safeId, origin: parsedOrigin.origin, label: draft.services[idx].label || label }; }
      else draft.services.push({ id: safeId, origin: parsedOrigin.origin, label });
      const issues = validateDocument('profile', draft);
      if (issues.length) throw new Error(`profile.json 校验失败：${issues.map(item => item.message).join('；')}`);
    }, { expectedEtag: existing.etag });
  } else {
    const fresh = { schema: SCHEMA_VERSION, id: projectId, ...(isValidSlug(slug) ? { slug } : {}), services: [{ id: safeId, origin: parsedOrigin.origin, label }] };
    const issues = validateDocument('profile', fresh);
    if (issues.length) throw new Error(`profile.json 校验失败：${issues.map(item => item.message).join('；')}`);
    saved = await write(profileFile, fresh, { expectedEtag: null });
  }
  return { serviceId: safeId, origin: parsedOrigin.origin, label, reused, profileDir: profileReal, etag: saved.etag };
}

function killProcessGroup(/** @type {any} */ child, /** @type {NodeJS.Signals} */ signal) {
  if (!child || (child.exitCode !== null && child.exitCode !== undefined) || (child.signalCode !== null && child.signalCode !== undefined)) return;
  let signaled = false;
  if (process.platform !== 'win32' && child.pid > 0) {
    disposeQuietly(() => { process.kill(-child.pid, signal); signaled = true; }, err => {
      if (!isExpectedErrorCode(err, ['ESRCH', 'EPERM'])) logUnexpected('向进程组发送信号失败', err);
    });
    if (signaled) return;
  }
  disposeQuietly(() => child.kill(signal), err => {
    if (!isExpectedErrorCode(err, ['ESRCH'])) logUnexpected('向子进程发送信号失败', err);
  });
}
function trackMiniappChild(/** @type {any} */ child) {
  if (!child) return () => {};
  if (!miniappExitHookInstalled) {
    miniappExitHookInstalled = true;
    process.once('exit', () => {
      for (const proc of [...activeMiniappChildren]) {
        activeMiniappChildren.delete(proc);
        killProcessGroup(proc, 'SIGKILL');
      }
    });
  }
  activeMiniappChildren.add(child);
  const untrack = () => { activeMiniappChildren.delete(child); };
  child.once?.('exit', untrack);
  return untrack;
}
const rejectInvalidTokens = (/** @type {any} */ request, /** @type {{ verifyControlToken?: any, verifyAgentToken?: any }} */ { verifyControlToken, verifyAgentToken }) => {
  const headers = request?.headers ?? {};
  for (const [header, code, message, fn] of [
    ['x-miyoo-control-token', 'CONTROL_TOKEN_INVALID', '控制令牌无效', verifyControlToken],
    ['x-miyoo-agent-token', 'AGENT_TOKEN_INVALID', 'Agent 租约令牌缺失或无效', verifyAgentToken],
  ]) {
    if (headers[header] !== undefined && (typeof fn !== 'function' || !fn(headers[header]))) {
      return { status: 403, body: { ok: false, code, message } };
    }
  }
  return null;
};
const toPublicSession = (/** @type {any} */ s) => (s ? {
  key: s.key, projectDir: s.projectDir, projectPath: s.projectPath, miniappDir: s.miniappDir,
  url: s.url, port: s.port, pid: s.pid ?? null, appId: s.appId ?? null,
  baseLibVersion: s.baseLibVersion ?? null, pages: s.pages ?? [], boardPaths: s.boardPaths ?? {},
  startedAt: s.startedAt, state: s.state,
} : null);
const normalizeDeviceProfile = (/** @type {any} */ device) => {
  if (!device || typeof device !== 'object') return DEFAULT_DEVICE_PROFILE;
  const num = (/** @type {unknown} */ v, /** @type {number} */ fb, min = 1) => { const n = Number(v); return Number.isFinite(n) && n >= min ? n : fb; };
  const str = (/** @type {unknown} */ v, /** @type {string} */ fb) => (typeof v === 'string' && v.trim() ? v.trim() : fb);
  return {
    model: str(device.model, DEFAULT_DEVICE_PROFILE.model), system: str(device.system, DEFAULT_DEVICE_PROFILE.system), platform: str(device.platform, DEFAULT_DEVICE_PROFILE.platform),
    screenWidth: num(device.screenWidth ?? device.w ?? device.width, DEFAULT_DEVICE_PROFILE.screenWidth),
    screenHeight: num(device.screenHeight ?? device.h ?? device.height, DEFAULT_DEVICE_PROFILE.screenHeight),
    pixelRatio: num(device.pixelRatio ?? device.dpr, DEFAULT_DEVICE_PROFILE.pixelRatio),
    statusBarHeight: num(device.statusBarHeight ?? device.top, DEFAULT_DEVICE_PROFILE.statusBarHeight, 0),
    safeAreaBottom: num(device.safeAreaBottom ?? device.bottom, DEFAULT_DEVICE_PROFILE.safeAreaBottom, 0),
  };
};

/**
 * 独立路由处理器（提取至顶层以保持工厂函数职责清晰与复杂度收敛）
 * @param {Record<string, any>} mgr
 * @param {any} request
 * @param {string} subpath
 * @param {Record<string, any>} [ctx]
 */
async function handleMiniappHttpRoute(mgr, request, subpath, ctx = {}) {
  if (subpath !== '/api/miniapp-runtime' && subpath !== '/miniapp-runtime/health') return null;
  const { origin, meta, rt, profileDir, isPublicReview = false, readJsonBody, verifyControlToken, verifyAgentToken } = ctx;
  if (isPublicReview || !mgr.enabled) {
    return { status: 403, body: { ok: false, code: 'PUBLIC_ROUTE_FORBIDDEN', message: '公网评审模式禁止访问本地小程序运行时接口' } };
  }
  const tokenErr = rejectInvalidTokens(request, { verifyControlToken, verifyAgentToken });
  if (tokenErr) return tokenErr;
  const method = request.method ?? 'GET';
  const isHealthPath = subpath === '/miniapp-runtime/health';
  return enforceZeroTrustRoute(
    request,
    {
      allowedDomains: [TRUST_DOMAINS.LOCAL_OWNER, TRUST_DOMAINS.TRUSTED_AGENT],
      methods: isHealthPath ? ['GET'] : ['GET', 'POST'],
      allowFetchSiteNone: method === 'GET', requireOrigin: method === 'POST', redactOutbound: false,
      publicForbiddenMessage: '公网评审模式禁止访问本地小程序运行时接口',
      crossSiteMessage: '禁止跨站访问本地小程序运行时接口',
    },
    { origin, isPublicReview: false, verifyPageToken: method === 'POST' ? rt?.verifyPageToken : null, verifyControlToken, verifyAgentToken },
    async () => {
      const queryMiniappDir = new URL(request.url, origin).searchParams.get('miniappDir') || '';
      let loaded = null;
      if (rt?.load) {
        try { loaded = await rt.load(); } catch (error) { logUnexpected('加载项目配置失败', error); }
      }
      const codeRoot = typeof loaded?.profile?.codeRoot === 'string' && loaded.profile.codeRoot.trim() && profileDir
        ? path.resolve(profileDir, loaded.profile.codeRoot) : meta.projectDir;
      if (isHealthPath) {
        const health = await mgr.healthCheck({ projectDir: codeRoot, miniappDir: queryMiniappDir });
        return { status: health.ok ? 200 : 503, body: health };
      }
      if (method === 'GET') {
        const status = await mgr.getStatus({ projectDir: codeRoot, miniappDir: queryMiniappDir });
        const service = (loaded?.routing?.summary?.services ?? []).find((/** @type {any} */ item) => item.id === MINIAPP_LOCAL_SERVICE_ID) ?? null;
        return { status: 200, body: { ...status, service } };
      }
      const body = typeof readJsonBody === 'function' ? await readJsonBody(request) : null;
      if (body !== null && !isPlainObject(body)) return { status: 400, body: { ok: false, code: 'INVALID_BODY', message: '请求体必须是 JSON 对象' } };
      const payload = body ?? {};
      const action = typeof payload.action === 'string' ? payload.action : 'start';
      const miniappDir = typeof payload.miniappDir === 'string' ? payload.miniappDir : queryMiniappDir;
      try {
        if (action === 'install') return { status: 200, body: { ok: true, action, ...(await mgr.ensureInstalled({ autoInstall: true })) } };
        if (action === 'stop') return { status: 200, body: { ok: true, action, ...(await mgr.stopForProject(codeRoot, miniappDir)) } };
        if (action === 'health') {
          const health = await mgr.healthCheck({ projectDir: codeRoot, miniappDir });
          return { status: health.ok ? 200 : 503, body: health };
        }
        if (action === 'restart') await mgr.stopForProject(codeRoot, miniappDir);
        else if (action !== 'start') return { status: 400, body: { ok: false, code: 'INVALID_ACTION', message: `不支持的动作：${action}` } };
        const session = /** @type {any} */ (await mgr.start({
          projectDir: codeRoot, ownerProjectDir: meta.projectDir, miniappDir,
          port: Number.isInteger(payload.port) && payload.port >= 0 ? payload.port : 0,
          watch: payload.watch !== false, device: payload.device ?? null, autoInstall: payload.autoInstall !== false,
        }));
        let service = null;
        if (payload.registerService !== false) {
          service = await upsertMiniappLocalService({
            projectDir: meta.projectDir, profileDir, miyooHomeDir: mgr.miyooHomeDir, slug: meta.slug,
            serviceId: typeof payload.serviceId === 'string' ? payload.serviceId : MINIAPP_LOCAL_SERVICE_ID,
            origin: session?.url,
          });
          if (meta.profileDir !== service.profileDir) meta.profileDir = service.profileDir;
          rt?.events?.notifyChangesUpdated?.();
        }
        return { status: 200, body: { ok: true, action, session, service, pages: session?.pages ?? [], boardPaths: session?.boardPaths ?? {} } };
      } catch (error) {
        return { status: 422, body: { ok: false, code: 'MINIAPP_RUNTIME_FAILED', message: redactHeadersAndSecrets(formatErrorMessage(error)) } };
      }
    },
  );
}

/**
 * 创建独立的小程序本地活页运行时管理器（基于 `@open-wxa/wxa-runner-core@0.12.3`）
 */
/** @param {Record<string, any>} [options] */
export function createMiniappRuntimeManager(options = {}) {
  const {
    enabled = true, miyooHomeDir = null, runtimeDir = null, version = MINIAPP_RUNTIME_VERSION,
    allowAutoInstall = true, startupTimeoutMs = DEFAULT_STARTUP_TIMEOUT_MS,
    installTimeoutMs = DEFAULT_INSTALL_TIMEOUT_MS, stopGraceMs = DEFAULT_STOP_GRACE_MS,
    healthTimeoutMs = DEFAULT_HEALTH_TIMEOUT_MS, idleTimeoutMs = DEFAULT_MINIAPP_IDLE_MS,
    now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
    spawnImpl = nodeSpawn, installImpl = null, createSessionImpl = null, subprocessSupervisor = null,
    fetchImpl = (/** @type {Parameters<typeof fetch>} */ ...args) => globalThis.fetch(...args),
  } = options;
  const effectiveIdleMs = Number.isFinite(idleTimeoutMs) && idleTimeoutMs >= 0 ? Number(idleTimeoutMs) : DEFAULT_MINIAPP_IDLE_MS;
  const paths = resolveMiniappRuntimePaths({ miyooHomeDir, runtimeDir, version });
  /** @type {Map<string, any>} */ const sessions = new Map();
  /** @type {Map<string, Promise<any>>} */ const startingPromises = new Map();
  /** @type {Promise<void> | null} */ let installPromise = null;

  /** @param {any} session */
  function attachSessionIdleTimer(session) {
    /** @type {any} */ let idleTimer = null;
    const clearIdle = () => { if (idleTimer !== null) { clearTimer(idleTimer); idleTimer = null; } };
    const touch = () => {
      session.lastActivityAt = now(); clearIdle();
      if (effectiveIdleMs <= 0 || session.state !== 'running') return;
      idleTimer = setTimer(() => {
        idleTimer = null;
        if (session.state !== 'running') return;
        if (now() - session.lastActivityAt >= effectiveIdleMs) void disposeQuietly(() => session.stop(), err => logUnexpected('空闲回收小程序会话失败', err));
        else touch();
      }, effectiveIdleMs);
      idleTimer?.unref?.();
    };
    session.touch = touch; session.clearIdle = clearIdle; touch();
    return session;
  }

  async function sessionKeyFor(/** @type {string} */ projectDir, /** @type {string} */ miniappDir) {
    const baseReal = await realpath(projectDir);
    const { projectPath, relDir } = await resolveSafeMiniappProjectRoot(baseReal, miniappDir);
    return { key: `${baseReal}::${projectPath}`, projectDir: baseReal, projectPath, relDir: relDir || '.' };
  }

  async function ensureInstalled({ autoInstall = allowAutoInstall } = {}) {
    if (!enabled) throw new Error('当前模式已禁用小程序本地运行时');
    const state = await assertManagedCacheDir(paths);
    if (state.managed && existsSync(paths.entryFile)) {
      if (!existsSync(paths.setupFile)) await writeFile(paths.setupFile, NO_LOGIN_SETUP_SOURCE, 'utf8');
      return { installed: true, cacheDir: paths.versionDir, version: paths.version, setupFile: paths.setupFile, entryFile: paths.entryFile };
    }
    if (!autoInstall && !installImpl) throw new Error(`尚未初始化小程序运行时缓存（${MINIAPP_RUNTIME_PACKAGE}@${paths.version}）`);
    installPromise ??= Promise.resolve().then(async () => {
      if (installImpl) {
        await ensureManagedDirReady(paths);
        await installImpl({ paths, package: MINIAPP_RUNTIME_PACKAGE, version: paths.version });
        await writeRuntimeMarker(paths);
        return;
      }
      await defaultInstallRuntime({ paths, spawnImpl, timeoutMs: installTimeoutMs });
    }).finally(() => { installPromise = null; });
    await installPromise;
    return { installed: true, cacheDir: paths.versionDir, version: paths.version, setupFile: paths.setupFile, entryFile: paths.entryFile };
  }

  /** @param {{ key: string, projectDir: string, ownerProjectDir: string, projectPath: string, relDir: string, inspected: any, port: number, watch: boolean, device: any }} params */
  async function spawnWorkerSession({ key, projectDir, ownerProjectDir, projectPath, relDir, inspected, port, watch, device }) {
    const cfg = { entryFile: paths.entryFile, projectPath, setupFile: paths.setupFile, port: Number.isInteger(port) && port >= 0 ? port : 0, watch: watch !== false, device: normalizeDeviceProfile(device) };
    const child = spawnImpl(process.execPath, ['--input-type=module', '-e', WORKER_SCRIPT, JSON.stringify(cfg)], {
      cwd: paths.versionDir, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true,
    });
    const untrack = (() => { const u = trackMiniappChild(child), s = subprocessSupervisor?.trackProcess?.(child, { label: `miniapp-runtime:${path.basename(ownerProjectDir || projectDir || 'app')}`, kind: 'miniapp-runtime', scope: ownerProjectDir ? { projectDir: ownerProjectDir } : 'server', detached: process.platform !== 'win32', killGraceMs: stopGraceMs }); return () => { u(); s?.untrack?.(); }; })();
    /** @type {string[]} */
    const stderrLines = [];
    let stdoutBuf = '';
    const terminateChild = async () => {
      if (child.exitCode !== null || child.signalCode !== null) { untrack(); return; }
      await new Promise(resolve => {
        const onExit = () => { clearTimer(forceTimer); untrack(); resolve(undefined); };
        child.once('exit', onExit); killProcessGroup(child, 'SIGTERM');
        const forceTimer = setTimer(() => { child.off?.('exit', onExit); killProcessGroup(child, 'SIGKILL'); untrack(); resolve(undefined); }, stopGraceMs);
        forceTimer?.unref?.();
      });
    };
    const ready = await new Promise((resolve, reject) => {
      let settled = false;
      /** @param {any} chunk */
      const onStdout = chunk => {
        stdoutBuf += String(chunk ?? '');
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('{')) continue;
          try {
            const msg = JSON.parse(trimmed);
            if (msg?.type === 'ready' && msg.url && Number.isInteger(msg.port)) { done(null, msg); return; }
          } catch (error) { if (!(error instanceof SyntaxError)) logUnexpected('解析小程序运行时输出失败', error); }
        }
      };
      const onEarlyErr = (/** @type {any} */ error) => done(new Error(`拉起小程序运行时子进程失败：${error?.message || String(error)}`));
      const onEarlyExit = (/** @type {any} */ code, /** @type {any} */ signal) => {
        const d = tailBuffer(stderrLines);
        done(new Error(`小程序运行时子进程提前退出（code=${code ?? 'null'} signal=${signal ?? 'none'}）${d ? `：${d}` : ''}`));
      };
      const done = (/** @type {unknown} */ err, /** @type {any} */ value = undefined) => {
        if (settled) return;
        settled = true; clearTimer(timer); stdoutBuf = '';
        child.stdout?.off?.('data', onStdout) ?? child.stdout?.removeListener?.('data', onStdout);
        child.stdout?.resume?.(); child.off?.('error', onEarlyErr); child.off?.('exit', onEarlyExit);
        if (err) void terminateChild().finally(() => reject(err)); else resolve(value);
      };
      const timer = setTimer(() => { const d = tailBuffer(stderrLines); done(new Error(`启动小程序运行时超时${d ? `：${d}` : ''}`)); }, startupTimeoutMs);
      timer?.unref?.();
      child.stderr?.on('data', (/** @type {any} */ chunk) => appendLines(stderrLines, chunk));
      child.stdout?.on('data', onStdout); child.once('error', onEarlyErr); child.once('exit', onEarlyExit);
    });
    const pages = Array.isArray(ready.pages) && ready.pages.length ? ready.pages : inspected.pages;
    /** @type {any} */
    const session = {
      key, projectDir, ownerProjectDir, projectPath, miniappDir: relDir, url: ready.url, port: ready.port, pid: child.pid ?? null,
      appId: ready.appId ?? inspected.appId ?? null, baseLibVersion: ready.baseLibVersion ?? null, pages,
      boardPaths: Object.fromEntries(pages.map((/** @type {string} */ page) => [page, buildMiniappBoardPath(page)])),
      startedAt: new Date().toISOString(), lastActivityAt: now(), state: 'running', stderrTail: () => tailBuffer(stderrLines),
      stop: async () => {
        if (session.state === 'stopped') return;
        session.state = 'stopping';
        session.clearIdle?.();
        await terminateChild();
        session.state = 'stopped';
        if (sessions.get(key) === session) sessions.delete(key);
      },
    };
    child.once('exit', () => { session.clearIdle?.(); session.state = 'stopped'; untrack(); if (sessions.get(key) === session) sessions.delete(key); });
    return attachSessionIdleTimer(session);
  }

  /** @param {{ projectDir?: string, ownerProjectDir?: string | null, codeRoot?: string | null, miniappDir?: string, port?: number, watch?: boolean, device?: any, autoInstall?: boolean }} [params] */
  async function start({ projectDir = '', ownerProjectDir = null, codeRoot = null, miniappDir = '', port = 0, watch = true, device = null, autoInstall = allowAutoInstall } = {}) {
    if (!enabled) throw new Error('当前模式已禁用小程序本地运行时');
    const searchBase = codeRoot || projectDir;
    const info = await sessionKeyFor(searchBase, miniappDir);
    const ownerReal = ownerProjectDir
      ? await ignoreExpectedError(() => realpath(ownerProjectDir), FS_MISSING_CODES, path.resolve(ownerProjectDir))
      : info.projectDir;
    const existing = sessions.get(info.key);
    if (existing?.state === 'running') { existing.touch?.(); return toPublicSession(existing); }
    if (startingPromises.has(info.key)) return toPublicSession(await startingPromises.get(info.key));
    const promise = (async () => {
      const inspected = await inspectMiniappProject({ projectDir: searchBase, miniappDir });
      if (!inspected.hasConfig) throw new Error(`未在目标目录检测到 project.config.json 或 app.json：${inspected.projectPath}`);
      /** @type {any} */
      let session;
      if (createSessionImpl) {
        const inj = await createSessionImpl({ key: info.key, projectDir: info.projectDir, projectPath: inspected.projectPath, miniappDir: inspected.relDir, inspected, port, watch, device: normalizeDeviceProfile(device), paths });
        const pages = Array.isArray(inj.pages) && inj.pages.length ? inj.pages : inspected.pages;
        session = attachSessionIdleTimer({
          key: info.key, projectDir: info.projectDir, ownerProjectDir: ownerReal, projectPath: inspected.projectPath, miniappDir: inspected.relDir,
          url: inj.url, port: inj.port ?? Number(new URL(inj.url).port), pid: inj.pid ?? null,
          appId: inj.appId ?? inspected.appId ?? null, baseLibVersion: inj.baseLibVersion ?? null, pages,
          boardPaths: Object.fromEntries(pages.map((/** @type {string} */ page) => [page, buildMiniappBoardPath(page)])),
          startedAt: new Date().toISOString(), lastActivityAt: now(), state: 'running', stderrTail: () => '',
          stop: async () => { if (session.state !== 'stopped') { session.state = 'stopping'; session.clearIdle?.(); await inj.stop?.(); session.state = 'stopped'; if (sessions.get(info.key) === session) sessions.delete(info.key); } },
        });
      } else {
        await ensureInstalled({ autoInstall });
        session = await spawnWorkerSession({ key: info.key, projectDir: info.projectDir, ownerProjectDir: ownerReal, projectPath: inspected.projectPath, relDir: inspected.relDir, inspected, port, watch, device });
      }
      sessions.set(info.key, session);
      return session;
    })().finally(() => { startingPromises.delete(info.key); });
    startingPromises.set(info.key, promise);
    return toPublicSession(await promise);
  }

  const stop = async (/** @type {string} */ key) => { const s = sessions.get(key); if (!s) return { stopped: false }; await s.stop(); return { stopped: true, key }; };
  const stopForProject = async (/** @type {string} */ projectDir, miniappDir = '') => {
    if (!projectDir) return { stopped: false };
    if (miniappDir) {
      const info = await ignoreExpectedError(() => sessionKeyFor(projectDir, miniappDir), FS_MISSING_CODES, null);
      return info ? stop(info.key) : { stopped: false };
    }
    const baseReal = await ignoreExpectedError(() => realpath(projectDir), FS_MISSING_CODES, path.resolve(projectDir));
    const pendingForProject = [...startingPromises.entries()]
      .filter(([k]) => k.startsWith(`${baseReal}::`))
      .map(([, p]) => p);
    if (pendingForProject.length) await Promise.allSettled(pendingForProject);
    const matched = [...sessions.values()].filter(s =>
      s.ownerProjectDir === baseReal || s.projectDir === baseReal || within(baseReal, s.projectDir) || within(baseReal, s.projectPath));
    if (!matched.length) return { stopped: false };
    await Promise.all(matched.map(s => disposeQuietly(() => s.stop(), err => logUnexpected('停止项目小程序会话失败', err))));
    return { stopped: true, ...(matched.length === 1 ? { key: matched[0].key } : {}) };
  };
  /** @type {Promise<any> | null} */
  let stopAllPromise = null;
  const stopAll = async () => {
    if (stopAllPromise) return stopAllPromise;
    stopAllPromise = (async () => {
      while (startingPromises.size > 0) {
        await Promise.allSettled([...startingPromises.values()]);
      }
      const list = [...sessions.values()];
      sessions.clear();
      await Promise.all(list.map(s => disposeQuietly(() => s.stop(), err => logUnexpected('停止小程序运行时会话失败', err))));
    })().finally(() => { stopAllPromise = null; });
    await stopAllPromise;
  };

  /** @param {{ key?: string | null, projectDir?: string | null, codeRoot?: string | null, miniappDir?: string }} [params] */
  async function healthCheck({ key = null, projectDir = null, codeRoot = null, miniappDir = '' } = {}) {
    let session = key ? sessions.get(key) : null;
    if (!session && (codeRoot || projectDir)) {
      const info = await ignoreExpectedError(() => sessionKeyFor(/** @type {string} */ (codeRoot || projectDir), miniappDir), FS_MISSING_CODES, null);
      if (info) session = sessions.get(info.key) ?? null;
    }
    if (!session || session.state !== 'running') return { ok: false, state: 'stopped', error: '小程序本地运行时未启动' };
    session.touch?.();
    const controller = new AbortController();
    const timer = setTimer(() => controller.abort(), healthTimeoutMs);
    timer?.unref?.();
    try {
      const res = await fetchImpl(`${session.url}/__wxa__/app-info.json`, { signal: controller.signal });
      if (!res.ok) return { ok: false, state: 'unhealthy', status: res.status, url: session.url };
      const info = await res.json();
      if (info?.buildError) return { ok: false, state: 'build-error', url: session.url, buildError: info.buildError };
      const pages = Array.isArray(info?.pages) ? info.pages : session.pages;
      return { ok: true, state: 'running', url: session.url, port: session.port, appId: info?.appid ?? session.appId ?? null, baseLibVersion: info?.baseLibVersion ?? session.baseLibVersion ?? null, pageCount: pages.length, pages };
    } catch (error) {
      return { ok: false, state: 'unreachable', url: session.url, error: redactHeadersAndSecrets(formatErrorMessage(error)), stderrTail: redactHeadersAndSecrets(session.stderrTail?.() || '') };
    } finally { clearTimer(timer); }
  }

  /** @param {{ projectDir?: string, codeRoot?: string | null, miniappDir?: string }} [params] */
  async function getStatus({ projectDir, codeRoot = null, miniappDir = '' } = {}) {
    const installed = Boolean(createSessionImpl) || isMiniappRuntimeInstalled({ miyooHomeDir, runtimeDir, version });
    let inspected = null;
    let session = null;
    if (codeRoot || projectDir) {
      const base = codeRoot || projectDir;
      try {
        inspected = await inspectMiniappProject({ projectDir: base, miniappDir });
        const found = sessions.get((await sessionKeyFor(/** @type {string} */ (base), miniappDir)).key);
        if (found?.state === 'running') { found.touch?.(); session = toPublicSession(found); }
      } catch (error) {
        if (!isExpectedErrorCode(error, FS_MISSING_CODES)) logUnexpected('查询小程序项目状态失败', error);
        inspected = null;
      }
    }
    return {
      ok: true, enabled, package: MINIAPP_RUNTIME_PACKAGE, version: paths.version, cacheDir: paths.versionDir, installed, running: Boolean(session), session,
      miniapp: inspected ? { detected: inspected.hasConfig, dir: inspected.relDir, appId: inspected.appId, miniprogramRoot: inspected.miniprogramRoot, entryPagePath: inspected.entryPagePath, pages: inspected.pages, subPackages: inspected.subPackages, pageCount: inspected.pages.length, boardPaths: inspected.boardPaths }
        : { detected: false, pages: [], subPackages: [], pageCount: 0, boardPaths: {} },
    };
  }

  const mgrApi = {
    paths, version: paths.version, enabled, miyooHomeDir, ensureInstalled,
    isInstalled: () => Boolean(createSessionImpl) || isMiniappRuntimeInstalled({ miyooHomeDir, runtimeDir, version }),
    start, stop, stopForProject, stopAll, dispose: () => stopAll(), getStatus, healthCheck,
    handleRoute: (/** @type {any} */ req, /** @type {string} */ sub, /** @type {Record<string, any>} */ ctx = {}) => handleMiniappHttpRoute(mgrApi, req, sub, ctx),
    listSessions: () => [...sessions.values()].map(toPublicSession),
  };
  return mgrApi;
}

/** @type {any} */
let sharedRuntime = null;
export function getSharedMiniappRuntime(/** @type {Record<string, any>} */ options = {}) { return (sharedRuntime ??= createMiniappRuntimeManager(options)); }
export async function disposeSharedMiniappRuntime() { if (!sharedRuntime) return; const current = sharedRuntime; sharedRuntime = null; await current.stopAll(); }
