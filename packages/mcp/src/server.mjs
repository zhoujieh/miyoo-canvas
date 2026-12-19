#!/usr/bin/env node
import { accessSync, constants, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { CANVAS_HOSTNAME, localRequest } from '../../server/src/control.mjs';
import { projectIdFor, resolveProjectLocation } from '../../server/src/project-location.mjs';
import { sanitizeDisplayName } from '../../server/src/presence.mjs';
import { RUNTIME_VERSION } from '../../server/src/version.mjs';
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
import {
  DEFAULT_DEV_PORT,
  handleStatusTool,
  resolveMcpServerTarget,
  shouldAutoRegisterAgent,
  statusTools,
} from './tools/status.mjs';

export { MAX_STDIN_LINE_BYTES, DEFAULT_DEV_PORT, resolveMcpServerTarget, shouldAutoRegisterAgent };

const toolRegistry = new Map([
  ...statusTools.map(spec => [spec.name, { spec, handle: handleStatusTool }]),
  ...boardTools.map(spec => [spec.name, { spec, handle: handleBoardTool }]),
  ...linkTools.map(spec => [spec.name, { spec, handle: handleLinkTool }]),
  ...changeTools.map(spec => [spec.name, { spec, handle: handleChangeTool }]),
  ...serviceTools.map(spec => [spec.name, { spec, handle: handleServiceTool }]),
  ...scenarioTools.map(spec => [spec.name, { spec, handle: handleScenarioTool }]),
  ...feedbackTools.map(spec => [spec.name, { spec, handle: handleFeedbackTool }]),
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
];

const tools = TOOL_ORDER.map(toolName => toolRegistry.get(toolName).spec);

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
  '这是 MiYoo ux Canvas MCP 服务。操作画布前请先调用 miyoo_guide 阅读完整使用说明书；' +
  '初始化请调用 miyoo_init_project 仅创建骨架；新增内容请只按用户当前需求增量调用 miyoo_upsert_board 与 miyoo_upsert_link，禁止一次铺满整个项目。' +
  '新增画板优先省略 x/y 或使用 after 语义相对定位；已有画板坐标由用户掌控（同父容器更新传入 x/y/after 会被忽略），严禁直接编辑 canvas/layout.json 或先删再建已有画板。';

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
          text: `请先调用 miyoo_guide 核对规则，再仅为以下功能或页面范围增量添加画板与连线（禁止铺满整个项目，并按目标端选对设备预设）：\n\n${feature}\n\n完成后调用 miyoo_get_state 自查并向用户汇报本次添加的画板与连线。`,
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
}) {
  let pendingWrite = Promise.resolve();
  let pendingPresence = Promise.resolve();
  const trustedCaller = resolveTrustedCaller({ agentId: trustedAgentId, sessionId: trustedSessionId });
  const registeredAgentId = resolveRegisteredAgentId(trustedCaller);
  const origin = new URL(server);
  if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password ||
      !['localhost', CANVAS_HOSTNAME, '127.0.0.1', '[::1]'].includes(origin.hostname)) {
    throw new Error('画布服务必须使用无凭据的本机 HTTP(S) 地址');
  }
  function enqueuePresence(task) {
    const next = pendingPresence.then(task, task);
    pendingPresence = next.catch(() => {});
    return next;
  }
  function runSerializedWrite(task) {
    const writing = pendingWrite.then(task);
    pendingWrite = writing.catch(() => {});
    return writing;
  }
  function waitForPendingWrite() {
    return pendingWrite;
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
  async function requestPreviews(pathname, options) {
    const slug = await resolveBoundSlug({ project, origin, profile, miyooHomeDir });
    const res = await localRequest(origin.href, '/' + encodeURIComponent(slug) + pathname, options);
    if (!res) throw new Error('画布服务未运行或无法连接：' + origin.origin);
    const result = res.json ?? {};
    if (res.status < 200 || res.status >= 300) {
      throw new Error(result.message ?? '预览服务返回 HTTP ' + res.status);
    }
    return result;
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

function formatClientDisplayName(clientName) {
  return sanitizeDisplayName(clientName, 40);
}

/** Start the stdio JSON-RPC MCP server loop and agent heartbeat lifecycle. */
export function serve({
  input,
  output,
  project,
  server,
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
}) {
  const trustedCaller = resolveTrustedCaller({ agentId: trustedAgentId, sessionId: trustedSessionId });
  const origin = new URL(server);
  let clientType = null;
  let heartbeatTimer = null;
  let closed = false;
  let registered = false;
  let leaseToken = null;
  let syncQueue = Promise.resolve();

  function enqueueSync(task) {
    const next = syncQueue.then(task, task);
    syncQueue = next.catch(() => {});
    return next;
  }

  async function resolveRegistrationTarget() {
    const location = await resolveProjectLocation(project);
    const projectId = projectIdFor(location.root);
    const slug = await resolveBoundSlug({ project, origin, profile, miyooHomeDir });
    return { slug, projectId };
  }

  async function syncAgentRegistration(remove = false) {
    if (!trustedCaller) return false;
    if (!remove && closed) return false;
    if (remove && !registered) return false;
    const regAgentId = resolveRegisteredAgentId(trustedCaller);
    if (!regAgentId) return false;
    try {
      const { slug, projectId } = await resolveRegistrationTarget();
      if (!remove && closed) return false;
      const endpoint = '/' + encodeURIComponent(slug) + '/api/agents'
        + (remove ? '/' + encodeURIComponent(regAgentId) : '');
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
        ...(leaseToken && { 'X-Miyoo-Agent-Token': leaseToken }),
      };
      const response = await fetch(new URL(endpoint, origin), {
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
            leaseToken = data.leaseToken;
          }
          registered = true;
          return true;
        }
        if (response.status === 403 || response.status === 404) {
          leaseToken = null;
          registered = false;
        }
        return false;
      }
      registered = false;
      if (response.ok) leaseToken = null;
      return response.ok;
    } catch {
      return false;
    }
  }

  function ensureRegistered(force = false) {
    if (!trustedCaller || closed || !heartbeatTimer) return Promise.resolve(false);
    if (!force && registered && leaseToken) return Promise.resolve(true);
    return enqueueSync(() => {
      if (force) {
        registered = false;
        leaseToken = null;
      }
      return (!force && registered && leaseToken) ? true : syncAgentRegistration(false);
    });
  }

  const call = createCanvasTools({
    project,
    server,
    profile,
    miyooHomeDir,
    agentId: trustedAgentId,
    sessionId: trustedSessionId,
    serverScript,
    canvasDist,
    getClientDisplayName: () => formatClientDisplayName(clientType),
    getClientType: () => clientType,
    getLeaseToken: () => leaseToken,
    ensureRegistered: autoRegister ? ensureRegistered : null,
  });

  function startHeartbeat() {
    if (!autoRegister || !trustedCaller || heartbeatTimer || closed) return;
    void enqueueSync(() => syncAgentRegistration(false));
    heartbeatTimer = setInterval(() => {
      if (!closed) void enqueueSync(() => syncAgentRegistration(false));
    }, heartbeatMs);
    heartbeatTimer.unref?.();
  }

  function stopHeartbeatAndUnregister() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (trustedCaller) {
      return enqueueSync(() => syncAgentRegistration(true));
    }
    return Promise.resolve(false);
  }

  const send = message => output.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const error = (id, code, message) => send({ id, error: { code, message } });

  async function handleLine(line) {
    if (!line.trim()) return;
    let message;
    try { message = JSON.parse(line); }
    catch { return error(null, -32700, 'Parse error'); }
    if (!object(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string' ||
        (message.id !== undefined && !['number', 'string'].includes(typeof message.id) && message.id !== null)) {
      return error(null, -32600, 'Invalid Request');
    }
    const { id, method, params } = message;
    if (id === undefined) return;
    switch (method) {
      case 'initialize':
        if (typeof params?.clientInfo?.name === 'string') {
          clientType = sanitizeDisplayName(params.clientInfo.name, 64);
        }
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
          const result = await call(params.name, params.arguments === undefined ? {} : params.arguments);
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

function isMainEntry() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isMainEntry()) {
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
    const project = values.project ?? process.env.MIYOO_PROJECT ?? process.cwd();
    const target = await resolveMcpServerTarget({
      server: values.server ?? process.env.MIYOO_SERVER,
      miyooPort: process.env.MIYOO_PORT,
      miyooHome: process.env.MIYOO_HOME,
      profile: values.profile ?? process.env.MIYOO_PROFILE,
      project,
    });
    const instance = serve({
      input: process.stdin,
      output: process.stdout,
      project: target.project ?? project,
      server: target.server,
      profile: values.profile ?? process.env.MIYOO_PROFILE ?? target.profileDir ?? undefined,
      miyooHomeDir: target.miyooHomeDir ?? undefined,
      agentId: values['agent-id'],
      sessionId: values['session-id'],
      autoRegister: shouldAutoRegisterAgent({ devOnly: values['dev-only'], target }),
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
