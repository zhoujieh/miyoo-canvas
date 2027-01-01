#!/usr/bin/env node
// @ts-check
import { realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { disposeQuietly, formatErrorMessage, ignoreExpectedError } from '@miyoo/schema/errors';
import { sanitizeDisplayName } from '@miyoo/schema/presence';
import { localRequest } from '@miyoo/server/control';
import { RUNTIME_VERSION } from '@miyoo/server/version';
import { isMainEntry } from '@miyoo/server/runtime-utils';
import { logMcpStderr } from './stderr-log.mjs';
import {
  checkArguments,
  MAX_STDIN_LINE_BYTES,
  object,
  resolveBoundSlug,
  resolveRegisteredAgentId,
  resolveTrustedCaller,
} from './tools/common.mjs';
import {
  DEFAULT_DEV_PORT,
  isBroadSystemOrHomeDir,
  resolveMcpServerTarget,
  shouldAutoRegisterAgent,
} from './tools/status.mjs';
import {
  buildMissingProjectMessage,
  buildPresenceReportRequest,
  createRegistrationManager,
  createTargetResolver,
  extractCallProject,
  formatClientDisplayName,
  parseFileUriToDir,
  PROJECTLESS_TOOLS,
  resolvePreviewAuthHeaders,
  selectProjectFromRoots,
  targetKeyOf,
  validateServerOrigin,
} from './project-routing.mjs';
import { createStdioTransport } from './stdio-transport.mjs';
import {
  defaultCanvasDist,
  defaultServerScript,
  loadGuideText,
  prompts,
  renderPrompt,
  SERVER_INSTRUCTIONS,
  toolRegistry,
  tools,
} from './tool-registry.mjs';

export {
  MAX_STDIN_LINE_BYTES,
  DEFAULT_DEV_PORT,
  resolveMcpServerTarget,
  shouldAutoRegisterAgent,
  isBroadSystemOrHomeDir,
  parseFileUriToDir,
};

/** Assemble all MCP tool handlers bound to a project workspace and server origin. */
/**
 * @param {{
 *   project: string,
 *   server: string,
 *   profile?: string,
 *   miyooHomeDir?: string,
 *   agentId?: string,
 *   sessionId?: string,
 *   serverScript?: string,
 *   canvasDist?: string,
 *   getClientDisplayName?: (() => string | null) | null,
 *   getClientType?: (() => string | null) | null,
 *   getLeaseToken?: (() => string | null) | null,
 *   ensureRegistered?: ((force?: boolean) => Promise<boolean>) | null,
 *   queueState?: Record<string, any> | null,
 * }} options
 */
export function createCanvasTools({
  project,
  server,
  profile,
  miyooHomeDir,
  agentId: trustedAgentId,
  sessionId: trustedSessionId,
  serverScript = defaultServerScript(),
  canvasDist = defaultCanvasDist(),
  getClientDisplayName = null,
  getClientType = null,
  getLeaseToken = null,
  ensureRegistered = null,
  queueState = null,
}) {
  const queues = queueState ?? { pendingWrite: Promise.resolve(), pendingPresence: Promise.resolve() };
  queues.plannedQueues ??= new Map();
  queues.activeGeneratingTargets ??= new Map();
  queues.noAutoRelayBoards ??= new Map();
  const trustedCaller = resolveTrustedCaller({ agentId: trustedAgentId, sessionId: trustedSessionId });
  const registeredAgentId = resolveRegisteredAgentId(trustedCaller);
  const origin = validateServerOrigin(server);
  /** @param {() => Promise<any>} task */
  function enqueuePresence(task) {
    const next = queues.pendingPresence.then(task, task);
    queues.pendingPresence = Promise.resolve(disposeQuietly(next));
    return next;
  }
  /** @template T
   * @param {() => Promise<T>} task
   * @returns {Promise<T>} */
  function runSerializedWrite(task) {
    const writing = queues.pendingWrite.then(task);
    queues.pendingWrite = Promise.resolve(disposeQuietly(writing));
    return writing;
  }
  function waitForPendingWrite() {
    return queues.pendingWrite;
  }
  /** @param {any} agent
   * @param {boolean} [remove]
   * @param {boolean} [retried]
   * @returns {Promise<any>} */
  async function report(agent, remove = false, retried = false) {
    if (registeredAgentId && !getLeaseToken?.() && ensureRegistered) {
      await ensureRegistered().catch((/** @type {unknown} */ err) => { logMcpStderr('report 前置注册续期失败', err); return false; });
    }
    const leaseToken = getLeaseToken?.() ?? null;
    const slug = await resolveBoundSlug({ project, origin, profile, miyooHomeDir, requireReachable: true }); if (!slug) throw new Error('画布服务离线或当前项目尚未绑定到运行中的画布服务（fetch failed）');
    const { endpoint, payload } = buildPresenceReportRequest({ agent, registeredAgentId, slug, remove, clientType: getClientType?.(), clientDisplayName: getClientDisplayName?.() });
    const headers = await resolvePreviewAuthHeaders({ origin, miyooHomeDir, leaseToken, baseHeaders: !remove ? { 'Content-Type': 'application/json' } : undefined });
    const response = await fetch(new URL(endpoint, origin), {
      method: remove ? 'DELETE' : 'POST',
      ...(headers && Object.keys(headers).length && { headers }),
      ...(payload !== undefined && { body: JSON.stringify(payload) }),
      redirect: 'error',
      signal: AbortSignal.timeout(2000),
    });
    if (response.status === 403 && !retried && registeredAgentId && ensureRegistered) {
      if (await ensureRegistered(true).catch((/** @type {unknown} */ err) => { logMcpStderr('report 强制重注册失败', err); return false; })) {
        return report(agent, remove, true);
      }
    }
    const result = await response.json();
    if (!response.ok) throw new Error(result.message ?? '光标服务返回 HTTP ' + response.status);
    return result;
  }
  /** @param {string} pathname
   * @param {Record<string, any>} [options]
   * @param {boolean} [retried]
   * @returns {Promise<any>} */
  async function requestPreviews(pathname, options = {}, retried = false) {
    if (registeredAgentId && !getLeaseToken?.() && ensureRegistered) await ensureRegistered().catch((/** @type {unknown} */ err) => { logMcpStderr('requestPreviews 前置注册续期失败', err); return false; });
    const headers = await resolvePreviewAuthHeaders({ origin, miyooHomeDir, leaseToken: getLeaseToken?.() ?? null, baseHeaders: options?.headers });
    const slug = await resolveBoundSlug({ project, origin, profile, miyooHomeDir, requireReachable: true }); if (!slug) throw new Error('画布服务离线或当前项目尚未绑定到运行中的画布服务（fetch failed）');
    const res = await localRequest(origin.href, '/' + encodeURIComponent(slug) + pathname, headers ? { ...options, headers } : options);
    if (!res) throw new Error('画布服务未运行或无法连接：' + origin.origin);
    if (res.status === 403 && !retried && registeredAgentId && ensureRegistered && await ensureRegistered(true).catch((/** @type {unknown} */ err) => { logMcpStderr('requestPreviews 强制重注册失败', err); return false; })) return requestPreviews(pathname, options, true);
    if (!res.status || res.status < 200 || res.status >= 300) throw new Error(typeof res.json?.message === 'string' ? res.json.message : '预览服务返回 HTTP ' + (res.status ?? 0));
    return res.json ?? {};
  }

  const ctx = {
    project,
    origin,
    profile,
    miyooHomeDir,
    serverScript,
    canvasDist,
    trustedCaller,
    registeredAgentId,
    getClientDisplayName,
    getClientType,
    getLeaseToken,
    ensureRegistered,
    enqueuePresence,
    runSerializedWrite,
    waitForPendingWrite,
    report,
    requestPreviews,
    loadGuideText,
    plannedQueues: queues.plannedQueues,
    activeGeneratingTargets: queues.activeGeneratingTargets,
    noAutoRelayBoards: queues.noAutoRelayBoards,
  };

  /** @param {string} toolName
   * @param {Record<string, any>} [args] */
  return async function call(toolName, args = {}) {
    const entry = toolRegistry.get(toolName);
    if (!entry) throw new Error('未知工具：' + toolName);
    checkArguments(entry.spec.inputSchema, args);
    return entry.handle(toolName, args, ctx);
  };
}

const protocols = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const AGENT_HEARTBEAT_MS = 20_000;
const AGENT_TTL_MS = 60_000;
const DEFAULT_ROOTS_TIMEOUT_MS = 1500;
const DEFAULT_TARGET_CACHE_TTL_MS = 1500;

/** Start the stdio JSON-RPC MCP server loop and agent heartbeat lifecycle. */
/**
 * @param {{
 *   input: any,
 *   output: any,
 *   project?: string | null,
 *   explicitProject?: string | null,
 *   fallbackProject?: string | null,
 *   server?: string | null,
 *   explicitServer?: string | null,
 *   miyooPort?: string | number,
 *   miyooHome?: string,
 *   profile?: string,
 *   miyooHomeDir?: string,
 *   agentId?: string,
 *   sessionId?: string,
 *   serverScript?: string,
 *   canvasDist?: string,
 *   maxLineBytes?: number,
 *   heartbeatMs?: number,
 *   agentTtlMs?: number,
 *   autoRegister?: boolean,
 *   devOnly?: boolean,
 *   homeDir?: string,
 *   dynamicTarget?: boolean,
 *   targetResolverOptions?: Record<string, any> | null,
 *   rootsRequestTimeoutMs?: number,
 *   targetCacheTtlMs?: number,
 * }} options
 */
export function serve({
  input,
  output,
  project,
  explicitProject,
  fallbackProject,
  server,
  explicitServer,
  miyooPort,
  miyooHome,
  profile,
  miyooHomeDir,
  agentId: trustedAgentId,
  sessionId: trustedSessionId,
  serverScript,
  canvasDist,
  maxLineBytes = MAX_STDIN_LINE_BYTES,
  heartbeatMs = AGENT_HEARTBEAT_MS,
  agentTtlMs = AGENT_TTL_MS,
  autoRegister = true,
  devOnly = false,
  homeDir = os.homedir(),
  dynamicTarget = false,
  targetResolverOptions = null,
  rootsRequestTimeoutMs = DEFAULT_ROOTS_TIMEOUT_MS,
  targetCacheTtlMs = DEFAULT_TARGET_CACHE_TTL_MS,
}) {
  const resolvedExplicitProject = explicitProject !== undefined
    ? (typeof explicitProject === 'string' && explicitProject.trim() ? explicitProject.trim() : null)
    : (fallbackProject === undefined && typeof project === 'string' && project.trim() ? project.trim() : null);
  const resolvedFallbackProject = fallbackProject !== undefined
    ? fallbackProject
    : (resolvedExplicitProject ?? process.cwd());
  const resolvedExplicitServer = explicitServer !== undefined
    ? (typeof explicitServer === 'string' && explicitServer.trim() ? explicitServer.trim() : null)
    : (!dynamicTarget && typeof server === 'string' && server.trim() ? server.trim() : null);
  const useDynamicTarget = Boolean(dynamicTarget || !resolvedExplicitServer);

  if (resolvedExplicitServer) validateServerOrigin(resolvedExplicitServer);
  if (miyooPort !== undefined && miyooPort !== null && String(miyooPort).trim() !== '') {
    const parsedPort = Number(String(miyooPort).trim());
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      throw new Error('端口无效：' + miyooPort);
    }
  }

  const trustedCaller = resolveTrustedCaller({ agentId: trustedAgentId, sessionId: trustedSessionId });
  /** @type {string | null} */
  let clientType = null;
  /** @type {ReturnType<typeof setInterval> | null} */
  let heartbeatTimer = null;
  let closed = false;
  let clientSupportsRoots = false;
  let rootsLoaded = false;
  /** @type {string[]} */
  let sessionRoots = [];
  let rootsGeneration = 0;
  /** @type {Promise<string[]> | null} */
  let pendingRootsRefresh = null;
  const runners = new Map();
  const queuesByTarget = new Map();

  const resolveTargetForProject = createTargetResolver({
    useDynamicTarget,
    explicitServer: resolvedExplicitServer,
    miyooPort,
    miyooHome,
    miyooHomeDir,
    profile,
    homeDir,
    targetResolverOptions,
    targetCacheTtlMs,
  });

  const regManager = createRegistrationManager({
    trustedCaller,
    autoRegister,
    devOnly,
    agentTtlMs,
    getClientType: () => clientType,
    isClosed: () => closed,
    isHeartbeatActive: () => Boolean(heartbeatTimer),
  });

  /** @param {any} resolved */
  function getOrCreateToolRunner(resolved) {
    const targetKey = targetKeyOf(resolved);
    const runnerKey = JSON.stringify([resolved.project, targetKey]);
    let runner = runners.get(runnerKey);
    if (!runner) {
      const regEntry = regManager.getOrCreate(resolved);
      let queueState = queuesByTarget.get(targetKey);
      if (!queueState) {
        queueState = { pendingWrite: Promise.resolve(), pendingPresence: Promise.resolve(), plannedQueues: new Map(), activeGeneratingTargets: new Map(), noAutoRelayBoards: new Map() };
        queuesByTarget.set(targetKey, queueState);
      }
      runner = createCanvasTools({
        project: resolved.project,
        server: resolved.server,
        profile: resolved.profile,
        miyooHomeDir: resolved.miyooHomeDir,
        agentId: trustedAgentId,
        sessionId: trustedSessionId,
        serverScript,
        canvasDist,
        getClientDisplayName: () => formatClientDisplayName(clientType),
        getClientType: () => clientType,
        getLeaseToken: () => regEntry.leaseToken,
        ensureRegistered: regEntry.autoRegister ? (force => regManager.ensureRegistered(regEntry, force)) : null,
        queueState,
      });
      runners.set(runnerKey, runner);
    }
    return runner;
  }

  /** @param {string | null} callProject
   * @param {{ allowRootsFetch?: boolean }} [options] */
  async function resolveActiveProject(callProject, { allowRootsFetch = true } = {}) {
    if (callProject) return { project: callProject, source: 'arg' };
    if (clientSupportsRoots) {
      if (allowRootsFetch) await refreshRoots();
      const fromRoots = await selectProjectFromRoots(sessionRoots, { homeDir, useDynamicTarget, resolveTargetForProject });
      if (fromRoots.project) return { project: fromRoots.project, source: 'roots' };
      if (fromRoots.reason === 'ambiguous-roots' && !resolvedExplicitProject) {
        return { project: null, source: 'roots-ambiguous', candidates: fromRoots.candidates };
      }
    }
    if (resolvedExplicitProject) return { project: path.resolve(resolvedExplicitProject), source: 'cli-or-env' };
    const cwdFallback = path.resolve(resolvedFallbackProject ?? process.cwd());
    if (await isBroadSystemOrHomeDir(cwdFallback, homeDir)) {
      return { project: null, source: 'broad-fallback', fallbackDir: cwdFallback };
    }
    return { project: cwdFallback, source: 'cwd' };
  }

  async function syncActiveProjectRegistration({ allowRootsFetch = false } = {}) {
    if (!trustedCaller || !heartbeatTimer || closed) return false;
    const active = await resolveActiveProject(null, { allowRootsFetch }).catch((/** @type {unknown} */ err) => { logMcpStderr('解析当前激活项目失败', err); return null; });
    if (!active?.project) return false;
    const resolved = await resolveTargetForProject(active.project).catch((/** @type {unknown} */ err) => { logMcpStderr('解析当前项目目标服务失败', err); return null; });
    return resolved ? regManager.registerResolved(resolved) : false;
  }

  async function refreshRoots({ force = false } = {}) {
    if (!clientSupportsRoots || closed) return sessionRoots;
    if (!force && rootsLoaded && !pendingRootsRefresh) return sessionRoots;
    if (pendingRootsRefresh && !force) return pendingRootsRefresh;
    const gen = ++rootsGeneration;
    /** @type {Promise<string[]>} */
    const task = (async () => {
      try {
        const result = await transport.sendServerRequest('roots/list');
        if (gen !== rootsGeneration) return sessionRoots;
        const rawRoots = Array.isArray(result?.roots) ? result.roots : [];
        const parsed = [];
        const seen = new Set();
        for (const item of rawRoots) {
          const dir = parseFileUriToDir(item?.uri);
          if (!dir) continue;
          const dirStat = await ignoreExpectedError(() => stat(dir), ['ENOENT', 'ENOTDIR'], null);
          if (!dirStat?.isDirectory()) continue;
          const dirReal = await ignoreExpectedError(() => realpath(dir), ['ENOENT', 'ENOTDIR'], dir);
          if (seen.has(dirReal)) continue;
          seen.add(dirReal);
          parsed.push(dirReal);
        }
        sessionRoots = parsed;
        rootsLoaded = true;
        void syncActiveProjectRegistration({ allowRootsFetch: false });
        return sessionRoots;
      } catch (error) {
        logMcpStderr('刷新 MCP roots 失败', error);
        if (gen === rootsGeneration) rootsLoaded = true;
        return sessionRoots;
      } finally {
        if (pendingRootsRefresh && gen === rootsGeneration) pendingRootsRefresh = null;
      }
    })();
    pendingRootsRefresh = task;
    return task;
  }

  /** @param {string} toolName
   * @param {any} rawArgs */
  async function dispatchToolCall(toolName, rawArgs) {
    const entry = toolRegistry.get(toolName);
    if (!entry) throw new Error('未知工具：' + toolName);
    if (PROJECTLESS_TOOLS.has(toolName)) {
      checkArguments(entry.spec.inputSchema, rawArgs);
      return loadGuideText();
    }
    const { callProject, forwardedArgs } = await extractCallProject(toolName, rawArgs, {
      hasExplicitProject: Boolean(resolvedExplicitProject),
      homeDir,
    });
    const active = await resolveActiveProject(callProject);
    if (!active.project) {
      if (toolName === 'miyoo_status') {
        const statusEntry = toolRegistry.get(toolName);
        if (!statusEntry) throw new Error('未知工具：' + toolName);
        checkArguments(statusEntry.spec.inputSchema, forwardedArgs);
        return {
          ok: false, needsProject: true, code: 'PROJECT_NOT_SPECIFIED',
          message: buildMissingProjectMessage(active), cwd: active.fallbackDir ?? null,
          ...(active.candidates ? { candidates: active.candidates } : {}),
          server: { running: false, pointingTo: null, matchesCurrentProject: false }, project: null,
        };
      }
      throw new Error(buildMissingProjectMessage(active));
    }
    const bypassCache = toolName === 'miyoo_status' || toolName === 'miyoo_init_project';
    const resolved = await resolveTargetForProject(active.project, { bypassCache });
    return getOrCreateToolRunner(resolved)(toolName, forwardedArgs);
  }

  function startHeartbeat() {
    if (!autoRegister || !trustedCaller || heartbeatTimer || closed) return;
    heartbeatTimer = setInterval(() => {
      if (!closed) regManager.heartbeatAll();
    }, heartbeatMs);
    heartbeatTimer.unref?.();
    void syncActiveProjectRegistration({ allowRootsFetch: false });
  }

  function stopHeartbeatAndUnregister() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    return regManager.unregisterAll();
  }

  const transport = createStdioTransport({
    input,
    output,
    maxLineBytes,
    defaultTimeoutMs: rootsRequestTimeoutMs,
    onClose: () => {
      closed = true;
      stopHeartbeatAndUnregister();
    },
    async onMessage(line) {
      if (!line.trim()) return;
      let message;
      try { message = JSON.parse(line); }
      catch { return transport.error(null, -32700, 'Parse error'); }
      if (!object(message) || message.jsonrpc !== '2.0') {
        return transport.error(null, -32600, 'Invalid Request');
      }
      if (message.method === undefined && message.id !== undefined &&
          (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error'))) {
        transport.resolveServerResponse(message);
        return;
      }
      if (typeof message.method !== 'string' ||
          (message.id !== undefined && !['number', 'string'].includes(typeof message.id) && message.id !== null)) {
        return transport.error(null, -32600, 'Invalid Request');
      }
      const { id, method, params } = message;
      if (id === undefined) {
        if ((method === 'notifications/initialized' || method === 'notifications/roots/list_changed') && clientSupportsRoots) {
          void refreshRoots({ force: true });
        }
        return;
      }
      switch (method) {
        case 'initialize':
          if (typeof params?.clientInfo?.name === 'string') {
            clientType = sanitizeDisplayName(params.clientInfo.name, 64);
          }
          clientSupportsRoots = Boolean(object(params?.capabilities) && object(params.capabilities.roots));
          startHeartbeat();
          return transport.send({
            id,
            result: {
              protocolVersion: protocols.includes(params?.protocolVersion) ? params.protocolVersion : protocols[0],
              capabilities: { tools: {}, prompts: {} },
              serverInfo: { name: 'miyoo-canvas', version: RUNTIME_VERSION },
              instructions: SERVER_INSTRUCTIONS,
            },
          });
        case 'ping':
          return transport.send({ id, result: {} });
        case 'tools/list':
          return transport.send({ id, result: { tools } });
        case 'tools/call':
          if (!object(params) || typeof params.name !== 'string') return transport.error(id, -32602, 'Invalid params');
          try {
            const result = await dispatchToolCall(params.name, params.arguments === undefined ? {} : params.arguments);
            const text = typeof result === 'string' ? result : JSON.stringify(result);
            return transport.send({ id, result: { content: [{ type: 'text', text }] } });
          } catch (failure) {
            const errObj = /** @type {any} */ (failure);
            if (errObj?.code === 'BATCH_PAYLOAD_CHANGED') {
              return transport.send({
                id,
                result: {
                  isError: true,
                  content: [{
                    type: 'text',
                    text: JSON.stringify({
                      code: errObj.code, message: errObj.message,
                      batchId: errObj.batchId ?? null, payloadHash: errObj.payloadHash ?? null, items: errObj.items ?? [],
                    }),
                  }],
                },
              });
            }
            return transport.send({ id, result: { isError: true, content: [{ type: 'text', text: formatErrorMessage(failure) }] } });
          }
        case 'prompts/list':
          return transport.send({ id, result: { prompts } });
        case 'prompts/get':
          if (!object(params) || typeof params.name !== 'string') return transport.error(id, -32602, 'Invalid params');
          try {
            return transport.send({ id, result: renderPrompt(params.name, object(params.arguments) ? params.arguments : {}) });
          } catch (failure) {
            return transport.error(id, /** @type {any} */ (failure)?.rpcCode ?? -32602, formatErrorMessage(failure));
          }
        default:
          return transport.error(id, -32601, 'Method not found');
      }
    },
  });

  return {
    close() {
      closed = true;
      transport.close();
      return stopHeartbeatAndUnregister();
    },
  };
}

if (isMainEntry(import.meta.url)) {
  (async () => {
    const { values } = parseArgs({
      options: {
        project: { type: 'string' },
        server: { type: 'string' },
        profile: { type: 'string' },
        'agent-id': { type: 'string' },
        'session-id': { type: 'string' },
        'dev-only': { type: 'boolean', default: false },
      },
    });
    const instance = serve({
      input: process.stdin,
      output: process.stdout,
      explicitProject: values.project ?? process.env.MIYOO_PROJECT ?? null,
      fallbackProject: process.cwd(),
      explicitServer: values.server ?? process.env.MIYOO_SERVER ?? null,
      miyooPort: process.env.MIYOO_PORT,
      miyooHome: process.env.MIYOO_HOME,
      profile: values.profile ?? process.env.MIYOO_PROFILE ?? undefined,
      agentId: values['agent-id'],
      sessionId: values['session-id'],
      devOnly: values['dev-only'],
      dynamicTarget: true,
    });
    let exiting = false;
    /** @param {NodeJS.Signals} signal */
    const shutdownOnSignal = signal => {
      if (exiting) return;
      exiting = true;
      void Promise.race([
        Promise.resolve(disposeQuietly(() => instance.close(), (err) => logMcpStderr('关闭 MCP 服务失败', err))),
        delay(400),
      ]).finally(() => process.exit(signal === 'SIGINT' ? 130 : 143));
    };
    process.once('SIGINT', () => shutdownOnSignal('SIGINT'));
    process.once('SIGTERM', () => shutdownOnSignal('SIGTERM'));
  })().catch(error => {
    logMcpStderr('MCP 服务启动失败', formatErrorMessage(error));
    process.exitCode = 1;
  });
}
