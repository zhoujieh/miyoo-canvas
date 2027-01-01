// @ts-check
import { stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { disposeQuietly, ignoreExpectedError, isExpectedErrorCode } from '@miyoo/schema/errors';
import { sanitizeDisplayName } from '@miyoo/schema/presence';
import { CANVAS_HOSTNAME, readServerLock } from '@miyoo/server/control';
import { findNearestCanvasProjectRoot, projectIdFor, resolveProjectLocation } from '@miyoo/server/project-location';
import { logMcpStderr } from './stderr-log.mjs';
import {
  object,
  resolveBoundSlug,
  resolveRegisteredAgentId,
  stringFitsLength,
} from './tools/common.mjs';
import {
  isBroadSystemOrHomeDir,
  resolveMcpServerTarget,
  shouldAutoRegisterAgent,
} from './tools/status.mjs';

const MISSING_PATH_CODES = /** @type {const} */ (['ENOENT', 'ENOTDIR']);

export const PROJECT_ARG_SCHEMA = {
  type: 'string',
  minLength: 1,
  maxLength: 1024,
  description: '可选目标项目目录绝对路径（共享 MCP 进程或多项目会话下用于显式指定本次操作的目标项目，省略时按会话 roots 或默认工作区自动解析）。',
};

export const PROJECTLESS_TOOLS = new Set(['miyoo_guide']);

/** @param {any} spec */
export function withProjectParam(spec) {
  if (PROJECTLESS_TOOLS.has(spec.name)) return spec;
  if (Object.hasOwn(spec.inputSchema.properties ?? {}, 'project')) {
    return {
      ...spec,
      inputSchema: {
        ...spec.inputSchema,
        properties: {
          ...spec.inputSchema.properties,
          project: {
            ...spec.inputSchema.properties.project,
            description: '项目内相对子路径，或在共享 MCP 进程未锁定项目时传入目标项目目录绝对路径（禁止 .. 及系统/家目录）。',
          },
        },
      },
    };
  }
  return {
    ...spec,
    inputSchema: {
      ...spec.inputSchema,
      properties: {
        ...spec.inputSchema.properties,
        project: PROJECT_ARG_SCHEMA,
      },
    },
  };
}

/** 安全解析 MCP roots 中的 file:// URI 为本机绝对目录路径。 */
/** @param {unknown} uri */
export function parseFileUriToDir(uri) {
  if (typeof uri !== 'string') return null;
  const trimmed = uri.trim();
  if (!trimmed) return null;
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'file:') return null;
  if (url.hostname && url.hostname.toLowerCase() !== 'localhost') return null;
  let localPath;
  try {
    localPath = fileURLToPath(url);
  } catch {
    return null;
  }
  if (!localPath || localPath.includes('\0')) return null;
  return path.resolve(localPath);
}

/** @param {string} server */
export function validateServerOrigin(server) {
  const origin = new URL(server);
  if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password ||
      !['localhost', CANVAS_HOSTNAME, '127.0.0.1', '[::1]'].includes(origin.hostname)) {
    throw new Error('画布服务必须使用无凭据的本机 HTTP(S) 地址');
  }
  return origin;
}

/** @param {{ origin: URL, miyooHomeDir?: string, leaseToken?: string | null, baseHeaders?: Record<string, string> }} params */
export async function resolvePreviewAuthHeaders({ origin, miyooHomeDir, leaseToken, baseHeaders }) {
  if (leaseToken && !baseHeaders?.['X-Miyoo-Agent-Token']) {
    return { ...(baseHeaders ?? {}), 'X-Miyoo-Agent-Token': leaseToken };
  }
  if (!leaseToken && !baseHeaders?.['X-Miyoo-Agent-Token'] && !baseHeaders?.['X-Miyoo-Control-Token']) {
    const port = Number(origin.port || (origin.protocol === 'https:' ? 443 : 80));
    const lock = Number.isInteger(port) && port > 0 ? await ignoreExpectedError(() => readServerLock(port, miyooHomeDir), MISSING_PATH_CODES, null) : null;
    if (typeof lock?.token === 'string' && lock.token) {
      return { ...(baseHeaders ?? {}), 'X-Miyoo-Control-Token': lock.token };
    }
  }
  return baseHeaders;
}

/** @param {unknown} clientName */
export function formatClientDisplayName(clientName) {
  return sanitizeDisplayName(clientName, 40);
}

/**
 * @param {string} toolName
 * @param {any} rawArgs
 * @param {{ hasExplicitProject: boolean, homeDir?: string }} options
 */
export async function extractCallProject(toolName, rawArgs, { hasExplicitProject, homeDir = os.homedir() }) {
  if (PROJECTLESS_TOOLS.has(toolName) || !object(rawArgs) || !Object.hasOwn(rawArgs, 'project') || rawArgs.project === undefined) {
    return { callProject: null, forwardedArgs: rawArgs };
  }
  const rawProject = rawArgs.project;
  if (toolName === 'miyoo_init_project') {
    if (typeof rawProject !== 'string' || !stringFitsLength(rawProject, 1, 1024)) {
      return { callProject: null, forwardedArgs: rawArgs };
    }
    const trimmed = rawProject.trim();
    if (!trimmed || !path.isAbsolute(trimmed)) {
      return { callProject: null, forwardedArgs: rawArgs };
    }
    if (hasExplicitProject || await isBroadSystemOrHomeDir(trimmed, homeDir)) {
      return { callProject: null, forwardedArgs: rawArgs };
    }
    const dirStat = await ignoreExpectedError(() => stat(trimmed), MISSING_PATH_CODES, null);
    if (!dirStat?.isDirectory()) {
      throw new Error('项目目录不存在或不是目录：' + trimmed);
    }
    const forwardedArgs = { ...rawArgs };
    delete forwardedArgs.project;
    return { callProject: path.resolve(trimmed), forwardedArgs };
  }

  if (typeof rawProject !== 'string' || !stringFitsLength(rawProject, 1, 1024)) {
    throw new Error('工具参数无效：project');
  }
  const trimmed = rawProject.trim();
  if (!trimmed || trimmed.includes('\0') || !path.isAbsolute(trimmed)) {
    throw new Error('工具参数无效：project 必须为目标项目目录的绝对路径');
  }
  if (await isBroadSystemOrHomeDir(trimmed, homeDir)) {
    throw new Error('工具参数无效：project 不能指向家目录或系统宽泛目录，请传入具体项目目录的绝对路径');
  }
  const dirStat = await ignoreExpectedError(() => stat(trimmed), MISSING_PATH_CODES, null);
  if (!dirStat?.isDirectory()) {
    throw new Error('项目目录不存在或不是目录：' + trimmed);
  }
  const forwardedArgs = { ...rawArgs };
  delete forwardedArgs.project;
  return { callProject: path.resolve(trimmed), forwardedArgs };
}

/** @param {any} active */
export function buildMissingProjectMessage(active) {
  if (active.source === 'roots-ambiguous') {
    return `当前会话包含多个工作区目录（${active.candidates.join('、')}），无法自动确定目标项目；请在工具参数中传入目标项目目录的绝对路径 project。`;
  }
  return `当前 MCP 进程运行在宽泛目录（${active.fallbackDir ?? '未知'}）且未绑定具体项目；请在工具参数中传入目标项目目录的绝对路径 project，例如 { "project": "/path/to/your-project" }。`;
}

/**
 * @param {string[]} roots
 * @param {{ homeDir?: string, useDynamicTarget?: boolean, resolveTargetForProject?: ((dir: string) => Promise<any>) | null }} [options]
 */
export async function selectProjectFromRoots(roots, { homeDir = os.homedir(), useDynamicTarget = false, resolveTargetForProject = null } = {}) {
  if (!Array.isArray(roots) || roots.length === 0) {
    return { project: null, reason: 'empty' };
  }
  const usable = [];
  for (const dir of roots) {
    if (!(await isBroadSystemOrHomeDir(dir, homeDir))) {
      usable.push(dir);
    }
  }
  if (usable.length === 0) return { project: null, reason: 'broad-only' };
  if (usable.length === 1) {
    const nearest = await findNearestCanvasProjectRoot(usable[0], { homeDir }).catch((/** @type {unknown} */ err) => { if (!isExpectedErrorCode(err, MISSING_PATH_CODES)) logMcpStderr('查找最近画布项目根目录失败', err); return null; });
    return { project: nearest ?? usable[0], reason: 'single-root' };
  }

  const initializedRoots = new Set();
  for (const dir of usable) {
    const nearest = await findNearestCanvasProjectRoot(dir, { homeDir }).catch((/** @type {unknown} */ err) => { if (!isExpectedErrorCode(err, MISSING_PATH_CODES)) logMcpStderr('查找最近画布项目根目录失败', err); return null; });
    if (nearest) initializedRoots.add(nearest);
  }
  if (initializedRoots.size === 1) {
    return { project: [...initializedRoots][0], reason: 'unique-initialized-root' };
  }

  if (useDynamicTarget && resolveTargetForProject) {
    const devMatched = new Set();
    for (const dir of usable) {
      const resolved = await resolveTargetForProject(dir).catch((/** @type {unknown} */ err) => { logMcpStderr('解析候选项目目标服务失败', err); return null; });
      if (resolved?.target?.reason === 'dev-preview-lock') {
        devMatched.add(resolved.projectRoot ?? resolved.project ?? dir);
      }
    }
    if (devMatched.size === 1) {
      return { project: [...devMatched][0], reason: 'unique-dev-root' };
    }
  }

  return { project: null, reason: 'ambiguous-roots', candidates: usable };
}

/** @param {any} resolved */
export function targetKeyOf(resolved) {
  return JSON.stringify([
    resolved.projectRoot ?? resolved.project,
    resolved.server,
    resolved.profile ?? null,
    resolved.miyooHomeDir ?? null,
  ]);
}

/** 按项目隔离缓存 resolveMcpServerTarget 结果。 */
/**
 * @param {{
 *   useDynamicTarget: boolean,
 *   explicitServer?: string | null,
 *   miyooPort?: string | number,
 *   miyooHome?: string,
 *   miyooHomeDir?: string,
 *   profile?: string,
 *   homeDir?: string,
 *   targetResolverOptions?: Record<string, any> | null,
 *   targetCacheTtlMs?: number,
 * }} options
 */
export function createTargetResolver({
  useDynamicTarget,
  explicitServer,
  miyooPort,
  miyooHome,
  miyooHomeDir,
  profile,
  homeDir = os.homedir(),
  targetResolverOptions = null,
  targetCacheTtlMs = 1500,
}) {
  const targetCache = new Map();
  /** @param {string} projectDir
   * @param {{ bypassCache?: boolean }} [options] */
  return async function resolveTargetForProject(projectDir, { bypassCache = false } = {}) {
    const normalized = path.resolve(projectDir);
    if (!useDynamicTarget && explicitServer) {
      const location = await resolveProjectLocation(normalized).catch((/** @type {unknown} */ err) => { if (!isExpectedErrorCode(err, MISSING_PATH_CODES)) logMcpStderr('解析项目路径失败，回退输入路径', err); return { root: normalized }; });
      return {
        project: normalized,
        projectRoot: location.root,
        server: explicitServer,
        profile: profile ?? undefined,
        miyooHomeDir: miyooHomeDir ?? miyooHome ?? undefined,
        target: { server: explicitServer, reason: 'explicit-server', isDevPreview: false },
      };
    }

    const now = Date.now();
    if (!bypassCache && targetCacheTtlMs > 0) {
      const cached = targetCache.get(normalized);
      if (cached && cached.expiresAt > now) return cached.value;
    }

    const target = await /** @type {any} */ (resolveMcpServerTarget)({
      server: explicitServer,
      miyooPort,
      miyooHome: miyooHome ?? miyooHomeDir,
      profile,
      project: normalized,
      homeDir,
      ...(targetResolverOptions ?? {}),
    });
    const resolvedProject = path.resolve(target.project ?? normalized);
    const location = await resolveProjectLocation(resolvedProject).catch((/** @type {unknown} */ err) => { if (!isExpectedErrorCode(err, MISSING_PATH_CODES)) logMcpStderr('解析目标项目路径失败，回退输入路径', err); return { root: resolvedProject }; });
    const resolved = {
      project: resolvedProject,
      projectRoot: location.root,
      server: target.server,
      profile: profile ?? target.profileDir ?? undefined,
      miyooHomeDir: target.miyooHomeDir ?? miyooHome ?? miyooHomeDir ?? undefined,
      target,
    };
    if (targetCacheTtlMs > 0) {
      targetCache.set(normalized, { value: resolved, expiresAt: now + targetCacheTtlMs });
    }
    return resolved;
  };
}

/** 按目标项目隔离管理 Agent 心跳登记、租约令牌与退出注销。 */
/**
 * @param {{
 *   trustedCaller: any,
 *   autoRegister: boolean,
 *   devOnly: boolean,
 *   agentTtlMs: number,
 *   getClientType: () => string | null,
 *   isClosed: () => boolean,
 *   isHeartbeatActive: () => boolean,
 * }} options
 */
export function createRegistrationManager({
  trustedCaller,
  autoRegister,
  devOnly,
  agentTtlMs,
  getClientType,
  isClosed,
  isHeartbeatActive,
}) {
  const registrations = new Map();

  /** @param {any} entry
   * @param {() => Promise<any>} task */
  function enqueueEntrySync(entry, task) {
    const next = entry.syncQueue.then(task, task);
    entry.syncQueue = Promise.resolve(disposeQuietly(next));
    return next;
  }

  /** @param {any} resolved */
  function getOrCreate(resolved) {
    const key = targetKeyOf(resolved);
    let entry = registrations.get(key);
    if (!entry) {
      entry = {
        key,
        project: resolved.projectRoot ?? resolved.project,
        origin: validateServerOrigin(resolved.server),
        profile: resolved.profile,
        miyooHomeDir: resolved.miyooHomeDir,
        autoRegister: Boolean(autoRegister && /** @type {any} */ (shouldAutoRegisterAgent)({ devOnly, target: resolved.target })),
        registered: false,
        leaseToken: null,
        syncQueue: Promise.resolve(),
      };
      registrations.set(key, entry);
    }
    return entry;
  }

  /** @param {any} entry
   * @param {boolean} [remove] */
  async function syncEntry(entry, remove = false) {
    if (!trustedCaller) return false;
    if (!remove && (isClosed() || !entry.autoRegister)) return false;
    if (remove && !entry.registered) return false;
    const regAgentId = resolveRegisteredAgentId(trustedCaller);
    if (!regAgentId) return false;
    try {
      const location = await resolveProjectLocation(entry.project);
      const projectId = projectIdFor(location.root);
      const slug = await resolveBoundSlug({
        project: entry.project, origin: entry.origin, profile: entry.profile,
        miyooHomeDir: entry.miyooHomeDir, requireReachable: true,
      });
      if (!slug || (!remove && isClosed())) return false;
      const endpoint = '/' + encodeURIComponent(slug) + '/api/agents'
        + (remove ? '/' + encodeURIComponent(regAgentId) : '');
      const clientType = getClientType();
      const body = remove ? undefined : JSON.stringify({
        agentId: regAgentId,
        ...(clientType ? { agentType: clientType } : {}),
        name: formatClientDisplayName(clientType) ?? regAgentId.slice(0, 40),
        ...(trustedCaller.sessionId ? { sessionId: trustedCaller.sessionId } : {}),
        projectId,
        ttlMs: agentTtlMs,
      });
      const controlHeaders = await resolvePreviewAuthHeaders({
        origin: entry.origin, miyooHomeDir: entry.miyooHomeDir, leaseToken: null, baseHeaders: !remove ? { 'Content-Type': 'application/json' } : undefined,
      });
      const headers = { ...(controlHeaders ?? {}), ...(entry.leaseToken ? { 'X-Miyoo-Agent-Token': entry.leaseToken } : {}) };
      const response = await fetch(new URL(endpoint, entry.origin), {
        method: remove ? 'DELETE' : 'POST',
        ...(headers && Object.keys(headers).length && { headers }),
        ...(body !== undefined && { body }),
        redirect: 'error',
        signal: AbortSignal.timeout(remove ? 1000 : 2000),
      });
      if (!remove) {
        if (response.ok) {
          const data = await response.json().catch((/** @type {unknown} */ err) => { logMcpStderr('解析 Agent 注册响应 JSON 失败', err); return null; });
          if (typeof data?.leaseToken === 'string' && data.leaseToken) {
            entry.leaseToken = data.leaseToken;
          }
          entry.registered = true;
          return true;
        }
        if (response.status === 403 || response.status === 404) {
          entry.leaseToken = null;
          entry.registered = false;
        }
        return false;
      }
      entry.registered = false;
      if (response.ok) entry.leaseToken = null;
      return response.ok;
    } catch (error) {
      logMcpStderr('同步 Agent 注册状态失败', error);
      return false;
    }
  }

  /** @param {any} entry
   * @param {boolean} [force] */
  function ensureRegistered(entry, force = false) {
    if (!trustedCaller || isClosed() || !isHeartbeatActive() || !entry.autoRegister) return Promise.resolve(false);
    if (!force && entry.registered && entry.leaseToken) return Promise.resolve(true);
    return enqueueEntrySync(entry, async () => {
      if (force) {
        entry.registered = false;
        entry.leaseToken = null;
      }
      return (!force && entry.registered && entry.leaseToken) ? true : syncEntry(entry, false);
    });
  }

  /** @param {any} resolved */
  function registerResolved(resolved) {
    const entry = getOrCreate(resolved);
    if (!entry.autoRegister) return Promise.resolve(false);
    return enqueueEntrySync(entry, () => syncEntry(entry, false));
  }

  function heartbeatAll() {
    for (const entry of registrations.values()) {
      if (entry.autoRegister) {
        void enqueueEntrySync(entry, () => syncEntry(entry, false));
      }
    }
  }

  function unregisterAll() {
    if (!trustedCaller || registrations.size === 0) return Promise.resolve(false);
    const tasks = [];
    for (const entry of registrations.values()) {
      tasks.push(enqueueEntrySync(entry, () => syncEntry(entry, true)));
    }
    return Promise.all(tasks).then(results => results.some(Boolean));
  }

  return { getOrCreate, ensureRegistered, registerResolved, heartbeatAll, unregisterAll };
}

/**
 * 构造 `/api/presence` 上报请求路径与载荷（受托 Worker 投射 Bot 批次时保留 `bot:` 主体并携带 `batchId`）。
 * @param {{ agent: any, registeredAgentId: string | null, slug: string, remove: boolean, clientType?: string | null, clientDisplayName?: string | null }} opts
 */
export function buildPresenceReportRequest({ agent, registeredAgentId, slug, remove, clientType = null, clientDisplayName = null }) {
  const isDelegatedBot = Boolean(agent?.delegatedBotPresence === true && typeof agent?.agentId === 'string' && agent.agentId.startsWith('bot:'));
  const effectiveAgentId = isDelegatedBot ? agent.agentId : (registeredAgentId ?? agent.agentId);
  const queryBatch = remove && isDelegatedBot && typeof agent?.batchId === 'string' && agent.batchId
    ? `?batchId=${encodeURIComponent(agent.batchId)}`
    : '';
  const endpoint = '/' + encodeURIComponent(slug) + '/api/presence' + (remove ? '/' + encodeURIComponent(effectiveAgentId) + queryBatch : '');
  const { delegatedBotPresence: _flag, ...cleanAgent } = agent && typeof agent === 'object' ? agent : {};
  const payload = remove ? undefined : {
    ...cleanAgent,
    agentId: effectiveAgentId,
    name: sanitizeDisplayName(cleanAgent.name, 40) ?? (isDelegatedBot ? effectiveAgentId.slice(0, 40) : (clientDisplayName ?? effectiveAgentId.slice(0, 40))),
    ...(cleanAgent.agentType === undefined && !isDelegatedBot && clientType ? { agentType: clientType } : {}),
  };
  return { endpoint, payload };
}
