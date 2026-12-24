import { stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CANVAS_HOSTNAME, readServerLock } from '@miyoo/server/control';
import { findNearestCanvasProjectRoot, projectIdFor, resolveProjectLocation } from '@miyoo/server/project-location';
import { sanitizeDisplayName } from '@miyoo/server/presence';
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

export const PROJECT_ARG_SCHEMA = {
  type: 'string',
  minLength: 1,
  maxLength: 1024,
  description: '可选目标项目目录绝对路径（共享 MCP 进程或多项目会话下用于显式指定本次操作的目标项目，省略时按会话 roots 或默认工作区自动解析）。',
};

export const PROJECTLESS_TOOLS = new Set(['miyoo_guide']);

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

export function validateServerOrigin(server) {
  const origin = new URL(server);
  if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password ||
      !['localhost', CANVAS_HOSTNAME, '127.0.0.1', '[::1]'].includes(origin.hostname)) {
    throw new Error('画布服务必须使用无凭据的本机 HTTP(S) 地址');
  }
  return origin;
}

export async function resolvePreviewAuthHeaders({ origin, miyooHomeDir, leaseToken, baseHeaders }) {
  if (leaseToken && !baseHeaders?.['X-Miyoo-Agent-Token']) {
    return { ...(baseHeaders ?? {}), 'X-Miyoo-Agent-Token': leaseToken };
  }
  if (!leaseToken && !baseHeaders?.['X-Miyoo-Agent-Token'] && !baseHeaders?.['X-Miyoo-Control-Token']) {
    const port = Number(origin.port || (origin.protocol === 'https:' ? 443 : 80));
    const lock = Number.isInteger(port) && port > 0 ? await readServerLock(port, miyooHomeDir).catch(() => null) : null;
    if (typeof lock?.token === 'string' && lock.token) {
      return { ...(baseHeaders ?? {}), 'X-Miyoo-Control-Token': lock.token };
    }
  }
  return baseHeaders;
}

export function formatClientDisplayName(clientName) {
  return sanitizeDisplayName(clientName, 40);
}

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
    const dirStat = await stat(trimmed).catch(() => null);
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
  const dirStat = await stat(trimmed).catch(() => null);
  if (!dirStat?.isDirectory()) {
    throw new Error('项目目录不存在或不是目录：' + trimmed);
  }
  const forwardedArgs = { ...rawArgs };
  delete forwardedArgs.project;
  return { callProject: path.resolve(trimmed), forwardedArgs };
}

export function buildMissingProjectMessage(active) {
  if (active.source === 'roots-ambiguous') {
    return `当前会话包含多个工作区目录（${active.candidates.join('、')}），无法自动确定目标项目；请在工具参数中传入目标项目目录的绝对路径 project。`;
  }
  return `当前 MCP 进程运行在宽泛目录（${active.fallbackDir ?? '未知'}）且未绑定具体项目；请在工具参数中传入目标项目目录的绝对路径 project，例如 { "project": "/path/to/your-project" }。`;
}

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
    const nearest = await findNearestCanvasProjectRoot(usable[0], { homeDir }).catch(() => null);
    return { project: nearest ?? usable[0], reason: 'single-root' };
  }

  const initializedRoots = new Set();
  for (const dir of usable) {
    const nearest = await findNearestCanvasProjectRoot(dir, { homeDir }).catch(() => null);
    if (nearest) initializedRoots.add(nearest);
  }
  if (initializedRoots.size === 1) {
    return { project: [...initializedRoots][0], reason: 'unique-initialized-root' };
  }

  if (useDynamicTarget && resolveTargetForProject) {
    const devMatched = new Set();
    for (const dir of usable) {
      const resolved = await resolveTargetForProject(dir).catch(() => null);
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

export function targetKeyOf(resolved) {
  return JSON.stringify([
    resolved.projectRoot ?? resolved.project,
    resolved.server,
    resolved.profile ?? null,
    resolved.miyooHomeDir ?? null,
  ]);
}

/** 按项目隔离缓存 resolveMcpServerTarget 结果。 */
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
  return async function resolveTargetForProject(projectDir, { bypassCache = false } = {}) {
    const normalized = path.resolve(projectDir);
    if (!useDynamicTarget && explicitServer) {
      const location = await resolveProjectLocation(normalized).catch(() => ({ root: normalized }));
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

    const target = await resolveMcpServerTarget({
      server: explicitServer,
      miyooPort,
      miyooHome: miyooHome ?? miyooHomeDir,
      profile,
      project: normalized,
      homeDir,
      ...(targetResolverOptions ?? {}),
    });
    const resolvedProject = path.resolve(target.project ?? normalized);
    const location = await resolveProjectLocation(resolvedProject).catch(() => ({ root: resolvedProject }));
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

  function enqueueEntrySync(entry, task) {
    const next = entry.syncQueue.then(task, task);
    entry.syncQueue = next.catch(() => {});
    return next;
  }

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
        autoRegister: Boolean(autoRegister && shouldAutoRegisterAgent({ devOnly, target: resolved.target })),
        registered: false,
        leaseToken: null,
        syncQueue: Promise.resolve(),
      };
      registrations.set(key, entry);
    }
    return entry;
  }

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
        project: entry.project,
        origin: entry.origin,
        profile: entry.profile,
        miyooHomeDir: entry.miyooHomeDir,
      });
      if (!remove && isClosed()) return false;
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
      const headers = {
        ...(!remove && { 'Content-Type': 'application/json' }),
        ...(entry.leaseToken && { 'X-Miyoo-Agent-Token': entry.leaseToken }),
      };
      const response = await fetch(new URL(endpoint, entry.origin), {
        method: remove ? 'DELETE' : 'POST',
        ...(Object.keys(headers).length && { headers }),
        ...(body !== undefined && { body }),
        redirect: 'error',
        signal: AbortSignal.timeout(remove ? 1000 : 2000),
      });
      if (!remove) {
        if (response.ok) {
          const data = await response.json().catch(() => null);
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
    } catch {
      return false;
    }
  }

  function ensureRegistered(entry, force = false) {
    if (!trustedCaller || isClosed() || !isHeartbeatActive() || !entry.autoRegister) return Promise.resolve(false);
    if (!force && entry.registered && entry.leaseToken) return Promise.resolve(true);
    return enqueueEntrySync(entry, () => {
      if (force) {
        entry.registered = false;
        entry.leaseToken = null;
      }
      return (!force && entry.registered && entry.leaseToken) ? true : syncEntry(entry, false);
    });
  }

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
