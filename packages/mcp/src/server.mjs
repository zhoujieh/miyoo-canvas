#!/usr/bin/env node
import { accessSync, constants, readFileSync, realpathSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { localRequest } from '@miyoo/server/control';
import { sanitizeDisplayName } from '@miyoo/server/presence';
import { RUNTIME_VERSION } from '@miyoo/server/version';
import { createSerialQueue, isMainEntry } from '@miyoo/server/runtime-utils';
import {
  checkArguments,
  MAX_STDIN_LINE_BYTES,
  object,
  resolveBoundSlug,
  resolveRegisteredAgentId,
  resolveTrustedCaller,
  stringFitsLength,
} from './tools/common.mjs';
import { boardTools, handleBoardTool } from './tools/boards.mjs';
import { linkTools, handleLinkTool } from './tools/links.mjs';
import { changeTools, handleChangeTool } from './tools/changes.mjs';
import { serviceTools, handleServiceTool } from './tools/services.mjs';
import { scenarioTools, handleScenarioTool } from './tools/scenarios.mjs';
import { feedbackTools, handleFeedbackTool } from './tools/feedback.mjs';
import { askUserTools, handleAskUserTool } from './tools/ask-user.mjs';
import {
  DEFAULT_DEV_PORT,
  handleStatusTool,
  isBroadSystemOrHomeDir,
  resolveMcpServerTarget,
  shouldAutoRegisterAgent,
  statusTools,
} from './tools/status.mjs';
import {
  buildMissingProjectMessage,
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
  withProjectParam,
} from './project-routing.mjs';

export {
  MAX_STDIN_LINE_BYTES,
  DEFAULT_DEV_PORT,
  resolveMcpServerTarget,
  shouldAutoRegisterAgent,
  isBroadSystemOrHomeDir,
  parseFileUriToDir,
};

const toolRegistry = new Map([
  ...statusTools.map(spec => [spec.name, { spec, handle: handleStatusTool }]),
  ...boardTools.map(spec => [spec.name, { spec, handle: handleBoardTool }]),
  ...linkTools.map(spec => [spec.name, { spec, handle: handleLinkTool }]),
  ...changeTools.map(spec => [spec.name, { spec, handle: handleChangeTool }]),
  ...serviceTools.map(spec => [spec.name, { spec, handle: handleServiceTool }]),
  ...scenarioTools.map(spec => [spec.name, { spec, handle: handleScenarioTool }]),
  ...feedbackTools.map(spec => [spec.name, { spec, handle: handleFeedbackTool }]),
  ...askUserTools.map(spec => [spec.name, { spec, handle: handleAskUserTool }]),
]);

const TOOL_ORDER = [
  'miyoo_guide',
  'miyoo_init_project',
  'miyoo_status',
  'miyoo_configure_service',
  'miyoo_manage_identity',
  'miyoo_upsert_mock',
  'miyoo_record_mock',
  'miyoo_get_state',
  'miyoo_upsert_board',
  'miyoo_plan_boards',
  'miyoo_upsert_link',
  'miyoo_remove',
  'miyoo_set_presence',
  'miyoo_clear_presence',
  'miyoo_register_preview',
  'miyoo_unregister_preview',
  'miyoo_get_changes',
  'miyoo_ack_changes',
  'miyoo_report_changes',
  'miyoo_report_feedback',
  'miyoo_ask_user',
];

const tools = TOOL_ORDER.map(toolName => withProjectParam(toolRegistry.get(toolName).spec));

const prompts = [
  {
    name: 'init',
    description: '读取说明书并初始化当前项目的 MiYoo 画布骨架',
    arguments: [],
  },
  {
    name: 'add',
    description: '按指定功能或页面描述在画布上增量添加画板与连线',
    arguments: [
      { name: 'feature', description: '需要添加的功能范围或页面描述', required: true },
    ],
  },
];

const SERVER_INSTRUCTIONS =
  '这是 MiYoo Canvas MCP 服务。操作画布前请先调用 miyoo_guide 阅读完整使用说明书；' +
  '初始化请调用 miyoo_init_project 仅创建骨架；新增内容请只按用户当前需求增量调用 miyoo_plan_boards / miyoo_upsert_board 与 miyoo_upsert_link，禁止一次铺满整个项目。' +
  '【真实页面硬红线】必须优先读取并接入项目主应用既有真实路由、真实组件与真实接口数据源；新增页面须挂入主应用真实路由体系并复用项目真实服务/状态层，严禁另起独立静态假 .html 入口或手写假数据壳敷衍；展示空态、异常态、加载态、审核态、不同身份态等特定状态一律通过 miyoo_upsert_mock / miyoo_record_mock 代理层模拟方案或项目真实路由参数驱动，严禁篡改或伪造脱离主应用的静态演示页。' +
  '凡新做或重做页面，先调 miyoo_get_state 选定最匹配的顶层导航场景（含 0 画板空场景）作 parent，并按两种标准节奏推进：（1）串行逐页做（干一点放一点）：先调 miyoo_plan_boards({ mode: "sequential", ... }) 一次摆好空画板（x-agent-status: "building"），然后每写完 1 页代码立刻调 miyoo_upsert_board 填入真实 url 与 x-agent-status: "ready" 点亮该页（光标自动接力下一块；复用已运行开发服的热更新，严禁全部页面写完最后才一起建板或最后才重启服务）；（2）并行一起做（先全摆好板再出）：动笔前先调 miyoo_plan_boards({ mode: "parallel", ... }) 一次摆好全部空画板，各自完工各自点亮。' +
  '【排版铁律】miyoo_plan_boards 第一排（row: 0）固定定位核心主线流程从左往右排布；分支流程、弹窗/二级子页、异常/辅助状态页必须通过 branchOf 或 row: 1, 2... 往下分多行排布，禁止把所有页面无脑排成一长排。' +
  '新增画板优先省略 x/y 或使用 after/row/branchOf 语义定位；已有画板坐标由用户掌控（同父容器更新传入 x/y/after/row/branchOf 会被忽略），严禁直接编辑 canvas/layout.json 或先删再建已有画板。在共享 MCP 进程或多项目会话下，可在工具参数中传入目标项目目录的绝对路径 project 以避免连错项目。';

function loadGuideText() {
  for (const rel of ['./guide.md', '../guide.md']) {
    try {
      return readFileSync(new URL(rel, import.meta.url), 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  throw new Error('缺少说明书文件 guide.md');
}

function resolveExistingPath(candidates) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      accessSync(candidate, constants.R_OK);
      return candidate;
    } catch { /* 尝试下一个路径。 */ }
  }
  return candidates.find(Boolean);
}

function defaultServerScript() {
  return resolveExistingPath([
    fileURLToPath(new URL('./server/server.mjs', import.meta.url)),
    fileURLToPath(new URL('../../server/src/server.mjs', import.meta.url)),
    fileURLToPath(new URL('../../server/dist/server.mjs', import.meta.url)),
  ]);
}

function defaultCanvasDist() {
  return resolveExistingPath([
    process.env.MIYOO_CANVAS_DIST,
    fileURLToPath(new URL('./canvas-dist/', import.meta.url)),
    fileURLToPath(new URL('../canvas/dist/', import.meta.url)),
    fileURLToPath(new URL('../../canvas/dist/', import.meta.url)),
  ]);
}

function renderPrompt(promptName, args = {}) {
  if (promptName === 'init') {
    return {
      description: '初始化 MiYoo 画布骨架并打开服务',
      messages: [{
        role: 'user',
        content: {
          type: 'text',
          text: '请先调用 miyoo_guide 获取完整说明书，再调用 miyoo_init_project 初始化当前项目骨架（若能读出本地开发服务地址请传入参数，推断失败则向用户确认端口），最后告知用户画布访问网址与下一步按需添加方式。',
        },
      }],
    };
  }
  if (promptName === 'add') {
    if (typeof args.feature === 'string' && !stringFitsLength(args.feature, 0, 2000)) {
      const err = new Error('add prompt 参数 feature 超过 2000 字符上限');
      err.rpcCode = -32602;
      throw err;
    }
    const feature = typeof args.feature === 'string' ? args.feature.trim() : '';
    if (!feature) {
      const err = new Error('add prompt 缺少必填参数 feature');
      err.rpcCode = -32602;
      throw err;
    }
    return {
      description: '按需求增量添加画板与连线',
      messages: [{
        role: 'user',
        content: {
          type: 'text',
          text: `请先调用 miyoo_guide 与 miyoo_get_state 核对规则与已有顶层场景（含 0 画板空场景），再仅为以下功能或页面范围增量添加画板与连线（禁止铺满整个项目，并按目标端选对设备预设；必须优先接入项目主应用既有真实路由、真实组件与真实接口数据源，新增页须挂入主应用真实路由并复用真实服务/状态层，严禁另起独立静态假 .html 入口或手写假数据壳，展示空态/异常态/加载态/审核态/不同身份态一律走 miyoo_upsert_mock / miyoo_record_mock 或真实路由参数；多页新做/重做前先调 miyoo_plan_boards 一次摆好 building 空画板——第一排 row: 0 排核心主线从左往右，分支/弹窗/二级子页/异常态用 branchOf 或 row: 1, 2... 往下分多行排布，禁止排成一长排——再每写完 1 页立刻调 miyoo_upsert_board 传入真实 url 与 "ready" 逐页点亮；单页也可直接 miyoo_upsert_board 设 "building" 完成后再转 "ready"）：\n\n${feature}\n\n完成后调用 miyoo_get_state 自查并向用户汇报本次添加的画板与连线。`,
        },
      }],
    };
  }
  const err = new Error('未知 prompt：' + promptName);
  err.rpcCode = -32602;
  throw err;
}

/** Assemble all MCP tool handlers bound to a project workspace and server origin. */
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
  function enqueuePresence(task) {
    const next = queues.pendingPresence.then(task, task);
    queues.pendingPresence = next.catch(() => {});
    return next;
  }
  function runSerializedWrite(task) {
    const writing = queues.pendingWrite.then(task);
    queues.pendingWrite = writing.catch(() => {});
    return writing;
  }
  function waitForPendingWrite() {
    return queues.pendingWrite;
  }
  async function report(agent, remove = false, retried = false) {
    if (registeredAgentId && !getLeaseToken?.() && ensureRegistered) {
      await ensureRegistered().catch(() => false);
    }
    const effectiveAgentId = registeredAgentId ?? agent.agentId;
    const leaseToken = getLeaseToken?.() ?? null;
    const slug = await resolveBoundSlug({ project, origin, profile, miyooHomeDir });
    const endpoint = '/' + encodeURIComponent(slug) + '/api/presence' + (remove ? '/' + encodeURIComponent(effectiveAgentId) : '');
    const clientType = getClientType?.();
    const payload = remove ? undefined : {
      ...agent,
      agentId: effectiveAgentId,
      name: sanitizeDisplayName(agent.name, 40) ?? getClientDisplayName?.() ?? effectiveAgentId.slice(0, 40),
      ...(agent.agentType === undefined && clientType ? { agentType: clientType } : {}),
    };
    const headers = {
      ...(!remove && { 'Content-Type': 'application/json' }),
      ...(leaseToken && { 'X-Miyoo-Agent-Token': leaseToken }),
    };
    const response = await fetch(new URL(endpoint, origin), {
      method: remove ? 'DELETE' : 'POST',
      ...(Object.keys(headers).length && { headers }),
      ...(payload !== undefined && { body: JSON.stringify(payload) }),
      redirect: 'error',
      signal: AbortSignal.timeout(2000),
    });
    if (response.status === 403 && !retried && registeredAgentId && ensureRegistered) {
      if (await ensureRegistered(true).catch(() => false)) {
        return report(agent, remove, true);
      }
    }
    const result = await response.json();
    if (!response.ok) throw new Error(result.message ?? '光标服务返回 HTTP ' + response.status);
    return result;
  }
  async function requestPreviews(pathname, options = {}, retried = false) {
    if (registeredAgentId && !getLeaseToken?.() && ensureRegistered) await ensureRegistered().catch(() => false);
    const headers = await resolvePreviewAuthHeaders({ origin, miyooHomeDir, leaseToken: getLeaseToken?.() ?? null, baseHeaders: options?.headers });
    const slug = await resolveBoundSlug({ project, origin, profile, miyooHomeDir });
    const res = await localRequest(origin.href, '/' + encodeURIComponent(slug) + pathname, headers ? { ...options, headers } : options);
    if (!res) throw new Error('画布服务未运行或无法连接：' + origin.origin);
    if (res.status === 403 && !retried && registeredAgentId && ensureRegistered && await ensureRegistered(true).catch(() => false)) return requestPreviews(pathname, options, true);
    if (res.status < 200 || res.status >= 300) throw new Error(res.json?.message ?? '预览服务返回 HTTP ' + res.status);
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

  if (resolvedExplicitServer) {
    validateServerOrigin(resolvedExplicitServer);
  }
  if (miyooPort !== undefined && miyooPort !== null && String(miyooPort).trim() !== '') {
    const parsedPort = Number(String(miyooPort).trim());
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      throw new Error('端口无效：' + miyooPort);
    }
  }

  const trustedCaller = resolveTrustedCaller({ agentId: trustedAgentId, sessionId: trustedSessionId });
  let clientType = null;
  let heartbeatTimer = null;
  let closed = false;

  let clientSupportsRoots = false;
  let rootsLoaded = false;
  let sessionRoots = [];
  let rootsGeneration = 0;
  let pendingRootsRefresh = null;
  let nextServerRequestId = 0;
  const pendingServerRequests = new Map();
  const runners = new Map();
  const queuesByTarget = new Map();

  const send = message => output.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const error = (id, code, message) => send({ id, error: { code, message } });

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

  function sendServerRequest(method, params, timeoutMs = rootsRequestTimeoutMs) {
    if (closed) return Promise.reject(new Error('MCP server closed'));
    const reqId = `miyoo-srv-${++nextServerRequestId}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingServerRequests.delete(reqId);
        reject(new Error(`客户端请求超时：${method}`));
      }, timeoutMs);
      timer.unref?.();
      pendingServerRequests.set(reqId, { resolve, reject, timer });
      send({ id: reqId, method, ...(params !== undefined ? { params } : {}) });
    });
  }

  function cancelPendingServerRequests() {
    for (const [reqId, pending] of pendingServerRequests.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('MCP server closed'));
      pendingServerRequests.delete(reqId);
    }
  }

  async function resolveActiveProject(callProject, { allowRootsFetch = true } = {}) {
    if (callProject) return { project: callProject, source: 'arg' };
    if (clientSupportsRoots) {
      if (allowRootsFetch) await refreshRoots();
      const fromRoots = await selectProjectFromRoots(sessionRoots, {
        homeDir,
        useDynamicTarget,
        resolveTargetForProject,
      });
      if (fromRoots.project) return { project: fromRoots.project, source: 'roots' };
      if (fromRoots.reason === 'ambiguous-roots' && !resolvedExplicitProject) {
        return { project: null, source: 'roots-ambiguous', candidates: fromRoots.candidates };
      }
    }
    if (resolvedExplicitProject) {
      return { project: path.resolve(resolvedExplicitProject), source: 'cli-or-env' };
    }
    const cwdFallback = path.resolve(resolvedFallbackProject ?? process.cwd());
    if (await isBroadSystemOrHomeDir(cwdFallback, homeDir)) {
      return { project: null, source: 'broad-fallback', fallbackDir: cwdFallback };
    }
    return { project: cwdFallback, source: 'cwd' };
  }

  async function syncActiveProjectRegistration({ allowRootsFetch = false } = {}) {
    if (!trustedCaller || !heartbeatTimer || closed) return false;
    const active = await resolveActiveProject(null, { allowRootsFetch }).catch(() => null);
    if (!active?.project) return false;
    const resolved = await resolveTargetForProject(active.project).catch(() => null);
    return resolved ? regManager.registerResolved(resolved) : false;
  }

  async function refreshRoots({ force = false } = {}) {
    if (!clientSupportsRoots || closed) return sessionRoots;
    if (!force && rootsLoaded && !pendingRootsRefresh) return sessionRoots;
    if (pendingRootsRefresh && !force) return pendingRootsRefresh;
    const gen = ++rootsGeneration;
    const task = (async () => {
      try {
        const result = await sendServerRequest('roots/list');
        if (gen !== rootsGeneration) return sessionRoots;
        const rawRoots = Array.isArray(result?.roots) ? result.roots : [];
        const parsed = [];
        const seen = new Set();
        for (const item of rawRoots) {
          const dir = parseFileUriToDir(item?.uri);
          if (!dir) continue;
          const dirStat = await stat(dir).catch(() => null);
          if (!dirStat?.isDirectory()) continue;
          const dirReal = await realpath(dir).catch(() => dir);
          if (seen.has(dirReal)) continue;
          seen.add(dirReal);
          parsed.push(dirReal);
        }
        sessionRoots = parsed;
        rootsLoaded = true;
        void syncActiveProjectRegistration({ allowRootsFetch: false });
        return sessionRoots;
      } catch {
        if (gen === rootsGeneration) rootsLoaded = true;
        return sessionRoots;
      } finally {
        if (pendingRootsRefresh === task) pendingRootsRefresh = null;
      }
    })();
    pendingRootsRefresh = task;
    return task;
  }

  async function dispatchToolCall(toolName, rawArgs) {
    if (!toolRegistry.has(toolName)) throw new Error('未知工具：' + toolName);
    if (PROJECTLESS_TOOLS.has(toolName)) {
      checkArguments(toolRegistry.get(toolName).spec.inputSchema, rawArgs);
      return loadGuideText();
    }
    const { callProject, forwardedArgs } = await extractCallProject(toolName, rawArgs, {
      hasExplicitProject: Boolean(resolvedExplicitProject),
      homeDir,
    });
    const active = await resolveActiveProject(callProject);
    if (!active.project) {
      if (toolName === 'miyoo_status') {
        checkArguments(toolRegistry.get(toolName).spec.inputSchema, forwardedArgs);
        return {
          ok: false,
          needsProject: true,
          code: 'PROJECT_NOT_SPECIFIED',
          message: buildMissingProjectMessage(active),
          cwd: active.fallbackDir ?? null,
          ...(active.candidates ? { candidates: active.candidates } : {}),
          server: { running: false, pointingTo: null, matchesCurrentProject: false },
          project: null,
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
    cancelPendingServerRequests();
    return regManager.unregisterAll();
  }

  async function handleLine(line) {
    if (!line.trim()) return;
    let message;
    try { message = JSON.parse(line); }
    catch { return error(null, -32700, 'Parse error'); }
    if (!object(message) || message.jsonrpc !== '2.0') {
      return error(null, -32600, 'Invalid Request');
    }

    // 处理客户端对服务端请求（如 roots/list）的 JSON-RPC 响应
    if (message.method === undefined && message.id !== undefined &&
        (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error'))) {
      const pending = pendingServerRequests.get(message.id);
      if (pending) {
        pendingServerRequests.delete(message.id);
        clearTimeout(pending.timer);
        if (Object.hasOwn(message, 'error')) {
          pending.reject(new Error(message.error?.message ?? 'Client request error'));
        } else {
          pending.resolve(message.result);
        }
      }
      return;
    }

    if (typeof message.method !== 'string' ||
        (message.id !== undefined && !['number', 'string'].includes(typeof message.id) && message.id !== null)) {
      return error(null, -32600, 'Invalid Request');
    }
    const { id, method, params } = message;
    if (id === undefined) {
      if (method === 'notifications/initialized' && clientSupportsRoots) {
        void refreshRoots({ force: true });
      } else if (method === 'notifications/roots/list_changed' && clientSupportsRoots) {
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
        return send({
          id,
          result: {
            protocolVersion: protocols.includes(params?.protocolVersion) ? params.protocolVersion : protocols[0],
            capabilities: { tools: {}, prompts: {} },
            serverInfo: { name: 'miyoo-canvas', version: RUNTIME_VERSION },
            instructions: SERVER_INSTRUCTIONS,
          },
        });
      case 'ping':
        return send({ id, result: {} });
      case 'tools/list':
        return send({ id, result: { tools } });
      case 'tools/call':
        if (!object(params) || typeof params.name !== 'string') return error(id, -32602, 'Invalid params');
        try {
          const result = await dispatchToolCall(params.name, params.arguments === undefined ? {} : params.arguments);
          const text = typeof result === 'string' ? result : JSON.stringify(result);
          return send({ id, result: { content: [{ type: 'text', text }] } });
        } catch (failure) {
          if (failure?.code === 'BATCH_PAYLOAD_CHANGED') {
            return send({
              id,
              result: {
                isError: true,
                content: [{
                  type: 'text',
                  text: JSON.stringify({
                    code: failure.code,
                    message: failure.message,
                    batchId: failure.batchId ?? null,
                    payloadHash: failure.payloadHash ?? null,
                    items: failure.items ?? [],
                  }),
                }],
              },
            });
          }
          return send({ id, result: { isError: true, content: [{ type: 'text', text: failure.message }] } });
        }
      case 'prompts/list':
        return send({ id, result: { prompts } });
      case 'prompts/get':
        if (!object(params) || typeof params.name !== 'string') return error(id, -32602, 'Invalid params');
        try {
          return send({ id, result: renderPrompt(params.name, object(params.arguments) ? params.arguments : {}) });
        } catch (failure) {
          return error(id, failure.rpcCode ?? -32602, failure.message);
        }
      default:
        return error(id, -32601, 'Method not found');
    }
  }

  let chunks = [];
  let lineBytes = 0;
  let dropping = false;

  const onData = raw => {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8');
    let offset = 0;
    while (offset <= buf.length) {
      const nl = buf.indexOf(0x0A, offset);
      const end = nl === -1 ? buf.length : nl;
      const segLen = end - offset;

      if (!dropping) {
        if (lineBytes + segLen > maxLineBytes) {
          chunks = [];
          lineBytes = 0;
          dropping = true;
          error(null, -32600, `请求行超过 ${maxLineBytes} 字节上限`);
        } else if (segLen > 0) {
          chunks.push(offset === 0 && end === buf.length ? buf : buf.subarray(offset, end));
          lineBytes += segLen;
        }
      }

      if (nl === -1) break;
      if (dropping) {
        dropping = false;
      } else {
        let joined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
        if (joined.length > 0 && joined[joined.length - 1] === 0x0D) {
          joined = joined.subarray(0, joined.length - 1);
        }
        chunks = [];
        lineBytes = 0;
        void handleLine(joined.toString('utf8')).catch(failure => error(null, -32603, failure?.message ?? 'Internal error'));
      }
      offset = nl + 1;
      if (offset === buf.length) break;
    }
  };

  const onEnd = () => {
    if (!dropping && lineBytes > 0) {
      let joined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      if (joined.length > 0 && joined[joined.length - 1] === 0x0D) {
        joined = joined.subarray(0, joined.length - 1);
      }
      chunks = [];
      lineBytes = 0;
      void handleLine(joined.toString('utf8')).catch(failure => error(null, -32603, failure?.message ?? 'Internal error'));
    } else {
      chunks = [];
      lineBytes = 0;
      dropping = false;
    }
    closed = true;
    stopHeartbeatAndUnregister();
  };

  input.on('data', onData);
  input.on('end', onEnd);
  return {
    close() {
      closed = true;
      const cleanup = stopHeartbeatAndUnregister();
      input.off('data', onData);
      input.off('end', onEnd);
      chunks = [];
      lineBytes = 0;
      dropping = false;
      return cleanup;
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
    const explicitProject = values.project ?? process.env.MIYOO_PROJECT ?? null;
    const explicitServer = values.server ?? process.env.MIYOO_SERVER ?? null;
    const explicitProfile = values.profile ?? process.env.MIYOO_PROFILE ?? undefined;
    const instance = serve({
      input: process.stdin,
      output: process.stdout,
      explicitProject,
      fallbackProject: process.cwd(),
      explicitServer,
      miyooPort: process.env.MIYOO_PORT,
      miyooHome: process.env.MIYOO_HOME,
      profile: explicitProfile,
      agentId: values['agent-id'],
      sessionId: values['session-id'],
      devOnly: values['dev-only'],
      dynamicTarget: true,
    });
    let exiting = false;
    const shutdownOnSignal = signal => {
      if (exiting) return;
      exiting = true;
      void Promise.race([
        Promise.resolve(instance.close()).catch(() => {}),
        delay(400),
      ]).finally(() => process.exit(signal === 'SIGINT' ? 130 : 143));
    };
    process.once('SIGINT', () => shutdownOnSignal('SIGINT'));
    process.once('SIGTERM', () => shutdownOnSignal('SIGTERM'));
  })().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
