import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { patch, read, SCHEMA_VERSION, StoreError, write } from '@miyoo/schema';
import {
  createOrcaCliOps,
  ORCA_AGENT_LIST_CACHE_TTL_MS,
  ORCA_MAX_CONCURRENT_PROCESSES,
  tryParseOrcaJson as tryParseJson,
} from './orca-workspace.mjs';
import { within } from './project-location.mjs';
import { sanitizeDisplayName } from './presence.mjs';

const execFileAsync = promisify(execFile);

export const ORCA_SESSION_ID_RE = /^orca_session_id:[0-9a-f-]{8,64}$/i;
export const FORBIDDEN_HOST_REQUEST_KEYS = Object.freeze([
  'sessionId',
  'orcaSessionId',
  'agentEndpoint',
  'retryRequestId',
  'requestId',
  'now',
  'environment',
  'host',
  'caller',
]);
const SUPPORTED_HOSTS = new Set(['orca', 'custom-adapter']);
const VALID_AGENT_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const VALID_ENV_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const FORBIDDEN_BINDING_KEYS = new Set([
  'command', 'cmd', 'shell', 'exec', 'url', 'webhook', 'webhookUrl',
  'endpoint', 'origin', 'token', 'secret', 'password', 'credentials',
]);

export function expectedOrcaAgentId(sessionId) {
  return 'orca-' + createHash('sha256').update(sessionId).digest('hex').slice(0, 12);
}

export const sanitizeSessionTitle = (value, maxLen = 60) => sanitizeDisplayName(value, maxLen);

/**
 * 从 `orca agent show --json` 载荷中提取受信任会话标题。
 */
export function extractOrcaSessionTitle(payload, sessionId = null) {
  if (!isObject(payload)) return null;
  const root = isObject(payload.result) ? payload.result : payload;
  const places = Array.isArray(root.places) ? root.places : (Array.isArray(root.panes) ? root.panes : []);
  const bareId = typeof sessionId === 'string' && sessionId.startsWith('orca_session_id:')
    ? sessionId.slice('orca_session_id:'.length)
    : sessionId;
  const hit = bareId ? places.find(p => isObject(p) && (p.orcaSessionId === sessionId || p.orcaSessionId === bareId)) : null;
  const candidates = [root.title, root.agent?.title, root.session?.title, hit?.title, ...places.map(p => (isObject(p) ? p.title : null))];
  for (const raw of candidates) {
    const cleaned = sanitizeSessionTitle(raw, 60);
    if (cleaned) return cleaned;
  }
  return null;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function findForbiddenBindingKey(value) {
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findForbiddenBindingKey(item);
      if (hit) return hit;
    }
    return null;
  }
  if (!isObject(value)) return null;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_BINDING_KEYS.has(key)) return key;
    const hit = findForbiddenBindingKey(child);
    if (hit) return hit;
  }
  return null;
}

export function hashDeliveryPayload(payload) {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export function hashDeliveryText(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

export { formatWakeupBatchMessage } from './wakeup-message.mjs';

function getRawBindings(profile) {
  if (!isObject(profile)) return { ok: false, reason: 'unbound', message: '当前项目未配置本机 profile.json，无法解析 Agent 绑定' };
  const hasBindings = Object.hasOwn(profile, 'agentBindings');
  const hasXBindings = Object.hasOwn(profile, 'x-agent-bindings');
  if (hasBindings && hasXBindings) {
    return {
      ok: false,
      reason: 'ambiguous',
      message: '本机 profile.json 同时存在 agentBindings 与 x-agent-bindings，已拒绝自动猜测',
    };
  }
  const bindings = profile.agentBindings ?? profile['x-agent-bindings'];
  if (!isObject(bindings)) {
    return { ok: false, reason: 'unbound', message: '本机 profile.json 未配置 Agent 绑定' };
  }
  const forbiddenKey = findForbiddenBindingKey(bindings);
  if (forbiddenKey) {
    return {
      ok: false,
      reason: 'forbidden_binding_field',
      message: `本机 Agent 绑定禁止配置 ${forbiddenKey} 等命令、外部地址或凭证字段`,
    };
  }
  return { ok: true, bindings };
}

function validateBindingCandidate(candidate, fallbackAgentId = null) {
  if (Array.isArray(candidate)) {
    return { ok: false, reason: 'ambiguous', message: '同一逻辑目标配置了多个候选 Agent，已拒绝自动猜测' };
  }
  if (!isObject(candidate)) {
    return { ok: false, reason: 'unbound', message: 'Agent 绑定配置格式无效' };
  }
  if (candidate.ambiguous === true) {
    return { ok: false, reason: 'ambiguous', message: '目标 Agent 绑定存在歧义，请明确单一绑定' };
  }
  const agentId = candidate.agentId ?? fallbackAgentId;
  if (typeof agentId !== 'string' || !VALID_AGENT_ID_RE.test(agentId)) {
    return { ok: false, reason: 'unbound', message: 'Agent 绑定缺少有效的 agentId' };
  }
  if (candidate.kind === 'terminal' || candidate.sessionType === 'terminal' || candidate.isTerminal === true) {
    return {
      ok: false,
      agentId,
      reason: 'terminal_unsupported',
      message: `已绑定的 ${candidate.label || agentId} 为终端会话，不支持直接聊天唤醒`,
    };
  }
  if (candidate.online === false) {
    return {
      ok: false,
      agentId,
      reason: 'offline',
      message: `${candidate.label || agentId} 当前离线，已保留原修改单`,
    };
  }
  const host = candidate.host ?? candidate.channel ?? (candidate.sessionId ? 'orca' : 'none');
  if (host === 'none' || candidate.canWake === false) {
    return {
      ok: false,
      agentId,
      reason: 'channel_unavailable',
      message: `${candidate.label || agentId} 未配置可用的本地唤醒通道`,
    };
  }
  if (!['orca', 'custom-adapter'].includes(host)) {
    return {
      ok: false,
      agentId,
      reason: 'channel_unavailable',
      message: `不支持的本地唤醒通道：${host}`,
    };
  }
  const sessionId = candidate.sessionId ?? null;
  if (host === 'orca' && (typeof sessionId !== 'string' || !ORCA_SESSION_ID_RE.test(sessionId))) {
    return {
      ok: false,
      agentId,
      reason: 'unbound',
      message: `${candidate.label || agentId} 缺少有效的 Orca chat sessionId`,
    };
  }
  const environment = candidate.environment;
  if (environment !== undefined && environment !== null) {
    if (typeof environment !== 'string' || !VALID_ENV_RE.test(environment) || environment !== 'local') {
      return {
        ok: false,
        agentId,
        reason: 'channel_unavailable',
        message: '本地唤醒通道仅支持本机（local），禁止指定远程宿主环境',
      };
    }
  }
  return {
    ok: true,
    agentId,
    agentLabel: candidate.label || agentId,
    host,
    sessionId,
    environment: environment === 'local' ? 'local' : null,
    now: Boolean(candidate.now),
  };
}

/**
 * 从可信本机 profile.json 中按逻辑目标（sceneId > serviceId > defaultAgent）解析唯一权威 Agent 绑定。
 * 绝不从仓库 canvas/ 目录或画布请求载荷读取执行命令、外部地址、凭证或任意 sessionId。
 */
export function resolveAuthoritativeBinding({ profile, projectId, serviceId = null, sceneId = null, includeDefault = true } = {}) {
  const raw = getRawBindings(profile);
  if (!raw.ok) return raw;
  const bindings = raw.bindings;

  if (profile.id && projectId && profile.id !== projectId) {
    return { ok: false, reason: 'project_mismatch', message: '本机 profile 项目 ID 与当前工作区不一致，已拒绝串单' };
  }
  if (bindings.projectId && projectId && bindings.projectId !== projectId) {
    return { ok: false, reason: 'project_mismatch', message: 'Agent 绑定所属项目与当前工作区不一致，已拒绝串单' };
  }

  let candidate = null;
  if (sceneId && isObject(bindings.scenes) && Object.hasOwn(bindings.scenes, sceneId)) {
    candidate = bindings.scenes[sceneId];
  } else if (serviceId && isObject(bindings.services) && Object.hasOwn(bindings.services, serviceId)) {
    candidate = bindings.services[serviceId];
  } else if (includeDefault && Object.hasOwn(bindings, 'defaultAgent')) {
    candidate = bindings.defaultAgent;
  }

  if (!candidate) {
    return { ok: false, reason: 'unbound', message: '当前项目或服务尚未绑定可唤醒的 Agent' };
  }
  return validateBindingCandidate(candidate);
}

/**
 * 解析多个条目对应的唯一共同绑定目标；若同一批待通知条目跨越多个不同 Agent 或含冲突绑定，拒绝自动猜测。
 */
export function resolveBatchBinding({ profile, projectId, items = [], serviceId = null, includeDefault = true } = {}) {
  if (!items.length) {
    return { ok: false, reason: 'empty', message: '当前没有可通知的待修改或返修条目' };
  }
  const resolvedList = [];
  for (const item of items) {
    const resolved = resolveAuthoritativeBinding({
      profile,
      projectId,
      serviceId: serviceId ?? item.serviceId ?? null,
      sceneId: item.sceneId ?? null,
      includeDefault,
    });
    if (!resolved.ok) return resolved;
    resolvedList.push(resolved);
  }
  const first = resolvedList[0];
  for (const entry of resolvedList.slice(1)) {
    if (entry.agentId !== first.agentId || entry.host !== first.host || entry.sessionId !== first.sessionId) {
      return {
        ok: false,
        reason: 'ambiguous',
        message: '待修改条目关联了多个不同的 Agent，请按服务或画板分别通知',
      };
    }
  }
  return first;
}

/**
 * 收集本机 profile.json 中允许代表当前项目调用 MCP 工具的已绑定聊天 Agent 集合。
 */
export function collectBoundAgents({ profile, projectId } = {}) {
  const raw = getRawBindings(profile);
  if (!raw.ok) return { ok: false, reason: raw.reason, message: raw.message, agents: new Map() };
  const bindings = raw.bindings;
  if (profile.id && projectId && profile.id !== projectId) {
    return { ok: false, reason: 'project_mismatch', message: '本机 profile 与当前项目不一致', agents: new Map() };
  }
  if (bindings.projectId && projectId && bindings.projectId !== projectId) {
    return { ok: false, reason: 'project_mismatch', message: 'Agent 绑定所属项目与当前项目不一致', agents: new Map() };
  }

  const candidates = [];
  if (bindings.defaultAgent) candidates.push(bindings.defaultAgent);
  for (const mapName of ['services', 'scenes']) {
    if (isObject(bindings[mapName])) {
      for (const entry of Object.values(bindings[mapName])) {
        candidates.push(entry);
      }
    }
  }

  const agents = new Map();
  for (const entry of candidates) {
    if (Array.isArray(entry) || !isObject(entry)) continue;
    const id = entry.agentId;
    if (typeof id !== 'string' || !VALID_AGENT_ID_RE.test(id)) continue;
    if (entry.kind === 'terminal' || entry.sessionType === 'terminal' || entry.isTerminal === true) {
      agents.set(id, { ok: false, agentId: id, reason: 'terminal_unsupported', message: '终端会话不支持聊天修改单通道' });
      continue;
    }
    if (entry.ambiguous === true) {
      agents.set(id, { ok: false, agentId: id, reason: 'ambiguous', message: '该 Agent 存在歧义绑定' });
      continue;
    }
    const sessionId = entry.sessionId ?? null;
    const environment = entry.environment;
    if (environment !== undefined && environment !== null && environment !== 'local') {
      agents.set(id, { ok: false, agentId: id, reason: 'channel_unavailable', message: '禁止非本机宿主环境绑定' });
      continue;
    }
    const existing = agents.get(id);
    if (existing && existing.ok && existing.sessionId && sessionId && existing.sessionId !== sessionId) {
      agents.set(id, { ok: false, agentId: id, reason: 'ambiguous', message: '同一 agentId 绑定了多个不同会话，已拒绝自动猜测' });
      continue;
    }
    if (!existing) {
      agents.set(id, {
        ok: true,
        agentId: id,
        agentLabel: entry.label || id,
        host: entry.host ?? entry.channel ?? (sessionId ? 'orca' : 'none'),
        sessionId,
        environment: environment === 'local' ? 'local' : null,
      });
    }
  }
  return { ok: true, agents };
}

function failResult(reason, message, { definiteNotSent = true, unconfirmed = false, ...extra } = {}) {
  return { ok: false, definiteNotSent, unconfirmed, reason, message, ...extra };
}

export function sanitizeOrcaErrorMessage(text, fallback = '') {
  if (typeof text !== 'string') return fallback;
  const cleaned = text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !/^Command failed(?::|\s+with\s+exit\s+code\b)/i.test(line))
    .join(' ')
    .trim();
  return cleaned || fallback;
}

function extractOrcaErrorInfo(error, payload = null) {
  const candidates = [payload, tryParseJson(error?.stdout), tryParseJson(error?.stderr), tryParseJson(error?.message)];
  const parsed = candidates.find(item => isObject(item) && (
    item.ok === false || isObject(item.error) || typeof item.message === 'string' || typeof item.code === 'string'
  )) ?? null;
  const rawCode = parsed?.error?.code ?? parsed?.code ?? null;
  const errorCode = typeof rawCode === 'string' && rawCode.trim() ? rawCode.trim() : null;
  const rawJsonMessage = parsed?.error?.message ?? parsed?.message ?? null;
  const jsonMessage = sanitizeOrcaErrorMessage(typeof rawJsonMessage === 'string' ? rawJsonMessage : '');
  return { parsed, errorCode, jsonMessage };
}

function classifyOrcaError(error, { phase = 'send', isReplay = false, payload = null } = {}) {
  const combined = `${error?.message ?? ''}\n${error?.stderr ?? ''}\n${error?.stdout ?? ''}`;
  const { errorCode, jsonMessage } = extractOrcaErrorInfo(error, payload);
  const searchText = [errorCode, jsonMessage, sanitizeOrcaErrorMessage(combined)].filter(Boolean).join('\n');
  const isTimeout = Boolean(
    error?.killed || error?.signal === 'SIGTERM' || error?.code === 'ETIMEDOUT'
    || errorCode === 'timeout' || errorCode === 'ETIMEDOUT'
  );
  const isTerminal = errorCode === 'terminal_unsupported' || /terminal/i.test(errorCode ?? '') || /terminal/i.test(searchText);
  const isAgentUnknown = errorCode === 'agent_unknown' || /\bno\s+agent\b/i.test(searchText);
  const isOffline = isAgentUnknown
    || ['agent_not_found', 'session_not_found', 'unknown_agent', 'offline'].includes(errorCode)
    || /not found|closed|offline|no session|unavailable/i.test(searchText);
  const offlineMessage = isAgentUnknown
    ? '会话不在或已关闭，请重新选择 Agent'
    : (phase === 'preflight' ? '绑定的 Orca 会话未打开或不可达，消息尚未发出' : '绑定的 Orca 会话未打开或不可达，已保留原修改单');

  if (error?.code === 'ENOENT') return failResult('channel_unavailable', '未检测到 Orca CLI，本机唤醒通道不可用');
  if (phase === 'preflight') {
    if (isTimeout) return failResult('preflight_timeout', '宿主会话预检超时，消息尚未发出，可安全重试');
    if (isTerminal) return failResult('terminal_unsupported', '目标 Orca 会话为终端会话，不支持聊天唤醒');
    if (isOffline) return failResult('offline', offlineMessage);
    return failResult(errorCode || 'preflight_failed', jsonMessage || '宿主会话预检失败，消息尚未发出');
  }
  if (isTimeout) {
    return failResult('timeout', '发送超时，暂无法确认对方是否收到，请先重新确认或放弃重发', { definiteNotSent: false, unconfirmed: true });
  }
  if (isReplay && (errorCode === 'receipt_expired' || /receipt|expired|unknown request|not found/i.test(searchText))) {
    return failResult('receipt_expired', '原消息的确认回执已失效或过期，为避免重复发送已拦截本次重发', {
      definiteNotSent: false, unconfirmed: true, receiptExpired: true,
    });
  }
  if (isTerminal) return failResult('terminal_unsupported', 'Orca 拒绝向终端会话发送聊天唤醒，请绑定 chat 会话');
  if (isOffline) return failResult('offline', offlineMessage);
  if (
    ['invalid_argument', 'invalid_option', 'usage_error', 'bad_request'].includes(errorCode)
    || /usage:|unknown option|missing required|invalid.*(argument|option|id)|refused before any turn/i.test(searchText)
  ) {
    return failResult('delivery_rejected', jsonMessage || 'Orca 宿主参数校验拒绝了唤醒请求');
  }
  return failResult(errorCode || 'delivery_unconfirmed', jsonMessage || '发送过程出现异常，暂无法确认是否已送达', {
    definiteNotSent: false, unconfirmed: true,
  });
}

function resolveOrcaConnectedTarget(agent) {
  if (!agent) return null;
  if (!agent.sessionId) {
    return {
      ok: false,
      reason: 'channel_unavailable',
      message: `${agent.name || agent.agentId} 缺少有效的 Orca 会话身份，无法直接唤醒`,
    };
  }
  return {
    ok: true,
    agentId: agent.agentId,
    agentLabel: agent.name || agent.agentId,
    host: 'orca',
    targetAddress: agent.sessionId,
    sessionId: agent.sessionId,
    environment: 'local',
    now: false,
  };
}

function authorizeOrcaBoundCaller({ profile, projectId, agentId, trustedCaller, dynamicMatch = null } = {}) {
  const trustedAgentId = typeof trustedCaller?.agentId === 'string' && trustedCaller.agentId.trim()
    ? trustedCaller.agentId.trim()
    : null;
  const trustedSessionId = typeof trustedCaller?.sessionId === 'string' && trustedCaller.sessionId.trim()
    ? trustedCaller.sessionId.trim()
    : null;
  if (!trustedAgentId && !trustedSessionId) {
    return {
      ok: false,
      status: 403,
      code: 'CALLER_IDENTITY_REQUIRED',
      message: '缺少受信任的 Agent 启动身份上下文（agentId 或 sessionId），拒绝调用参数自报身份',
    };
  }

  const collected = collectBoundAgents({ profile, projectId });
  if (!collected.ok) {
    if (dynamicMatch) {
      if (agentId !== undefined && agentId !== null && String(agentId).trim() && String(agentId).trim() !== dynamicMatch.agentId) {
        return {
          ok: false,
          status: 403,
          code: 'AGENT_IDENTITY_MISMATCH',
          message: `调用参数 agentId (${agentId}) 与受信任启动身份 (${dynamicMatch.agentId}) 不一致`,
        };
      }
      return { ok: true, agent: dynamicMatch };
    }
    return { ok: false, status: 403, code: collected.reason.toUpperCase(), message: collected.message };
  }

  if (trustedAgentId) {
    if (agentId !== undefined && agentId !== null && String(agentId).trim() && String(agentId).trim() !== trustedAgentId) {
      return {
        ok: false,
        status: 403,
        code: 'AGENT_IDENTITY_MISMATCH',
        message: `调用参数 agentId (${agentId}) 与受信任启动身份 (${trustedAgentId}) 不一致`,
      };
    }
    const bound = collected.agents.get(trustedAgentId);
    if (!bound) {
      if (dynamicMatch) {
        return { ok: true, agent: dynamicMatch };
      }
      return {
        ok: false,
        status: 403,
        code: 'AGENT_UNBOUND',
        message: `Agent "${trustedAgentId}" 未绑定到当前项目 (${projectId})，拒绝越权读取或回执`,
      };
    }
    if (!bound.ok) {
      return { ok: false, status: 403, code: bound.reason.toUpperCase(), message: bound.message };
    }
    if (trustedSessionId && bound.sessionId !== trustedSessionId) {
      return {
        ok: false,
        status: 403,
        code: 'SESSION_MISMATCH',
        message: `当前会话 (${trustedSessionId}) 与绑定会话不一致，拒绝越权操作`,
      };
    }
    return { ok: true, agent: bound };
  }

  const sessionMatches = [];
  for (const candidate of collected.agents.values()) {
    if (candidate.ok && candidate.sessionId === trustedSessionId) {
      sessionMatches.push(candidate);
    }
  }
  if (!sessionMatches.length) {
    if (dynamicMatch) {
      if (agentId !== undefined && agentId !== null && String(agentId).trim() && String(agentId).trim() !== dynamicMatch.agentId) {
        return {
          ok: false,
          status: 403,
          code: 'AGENT_IDENTITY_MISMATCH',
          message: `调用参数 agentId (${agentId}) 与受信任启动身份 (${dynamicMatch.agentId}) 不一致`,
        };
      }
      return { ok: true, agent: dynamicMatch };
    }
    return {
      ok: false,
      status: 403,
      code: 'AGENT_UNBOUND',
      message: `当前会话 (${trustedSessionId}) 未绑定为当前项目 (${projectId}) 的聊天 Agent`,
    };
  }
  const requestedAgentId = agentId !== undefined && agentId !== null && String(agentId).trim()
    ? String(agentId).trim()
    : null;
  if (requestedAgentId) {
    if (dynamicMatch && requestedAgentId === dynamicMatch.agentId) {
      return { ok: true, agent: dynamicMatch };
    }
    const exact = sessionMatches.find(candidate => candidate.agentId === requestedAgentId);
    if (exact) return { ok: true, agent: exact };
    const expectedIds = [
      ...sessionMatches.map(candidate => candidate.agentId),
      ...(dynamicMatch && !sessionMatches.some(c => c.agentId === dynamicMatch.agentId) ? [dynamicMatch.agentId] : []),
    ];
    return {
      ok: false,
      status: 403,
      code: 'AGENT_IDENTITY_MISMATCH',
      message: `调用参数 agentId (${agentId}) 与当前会话绑定身份 (${expectedIds.join(' / ')}) 不一致`,
    };
  }
  if (dynamicMatch) {
    return { ok: true, agent: dynamicMatch };
  }
  if (sessionMatches.length > 1) {
    return {
      ok: false,
      status: 403,
      code: 'AMBIGUOUS',
      message: '当前会话关联了多个不同 agentId，请在启动参数明确指定 agentId',
    };
  }
  return { ok: true, agent: sessionMatches[0] };
}

const ORCA_ADAPTER_CAPABILITIES = Object.freeze({
  defaultHost: 'orca',
  supportsHost(host) {
    return host === 'orca';
  },
  isWakeableAgent(agent) {
    return Boolean(agent?.sessionId);
  },
  resolveConnectedTarget: resolveOrcaConnectedTarget,
  resolveBatchBinding(params) {
    return resolveBatchBinding(params);
  },
  hasTargetAddress(routing) {
    return Boolean(routing?.targetAddress ?? routing?.sessionId);
  },
  getTargetCacheKey(routing) {
    const addr = routing?.targetAddress ?? routing?.sessionId ?? null;
    return addr ? `${addr}:${routing?.environment ?? ''}` : null;
  },
  matchesDeliveryReceipt(receipt, routing) {
    const addr = routing?.targetAddress ?? routing?.sessionId ?? null;
    if (!addr) return true;
    return Boolean(receipt && receipt.sessionId === addr);
  },
  buildReceiptTarget(routing) {
    return {
      host: routing.host,
      sessionId: routing.targetAddress ?? routing.sessionId ?? null,
      agentId: routing.agentId,
      environment: routing.environment ?? null,
      now: Boolean(routing.now),
    };
  },
  canReplayDelivery(receipt, { caller, routing, payloadHash, textHash } = {}) {
    return canReplayHostDelivery(receipt, {
      caller,
      host: routing?.host,
      sessionId: routing?.targetAddress ?? routing?.sessionId ?? null,
      environment: routing?.environment ?? null,
      now: Boolean(routing?.now),
      payloadHash,
      textHash,
    });
  },
  deriveOwnerIdentity({ batch, receipt } = {}) {
    const sessionAgentId = typeof receipt?.sessionId === 'string' && receipt.sessionId.trim()
      ? expectedOrcaAgentId(receipt.sessionId.trim())
      : null;
    const agentId = typeof batch?.agentId === 'string' && batch.agentId.trim()
      ? batch.agentId.trim()
      : sessionAgentId;
    return {
      agentId: agentId || null,
      extraFields: sessionAgentId && sessionAgentId !== agentId ? { sessionAgentId } : null,
    };
  },
  extractOwnerAgentIds(owner) {
    const ids = [];
    if (owner?.agentId) ids.push(owner.agentId);
    if (owner?.sessionAgentId) ids.push(owner.sessionAgentId);
    return ids;
  },
  canMatchBatchCandidate({ batch, trustedCaller } = {}) {
    if (!batch?.agentId) return false;
    const trustedAgentId = typeof trustedCaller?.agentId === 'string' && trustedCaller.agentId.trim()
      ? trustedCaller.agentId.trim()
      : null;
    if (trustedAgentId && batch.agentId !== trustedAgentId) return false;
    return true;
  },
  matchBatchIdentity({ batch, receipt, trustedCaller } = {}) {
    if (!batch?.agentId) return null;
    const trustedAgentId = typeof trustedCaller?.agentId === 'string' && trustedCaller.agentId.trim()
      ? trustedCaller.agentId.trim()
      : null;
    const trustedSessionId = typeof trustedCaller?.sessionId === 'string' && trustedCaller.sessionId.trim()
      ? trustedCaller.sessionId.trim()
      : null;
    if (trustedAgentId) {
      if (batch.agentId !== trustedAgentId) return null;
      if (receipt?.sessionId && receipt.sessionId !== trustedSessionId) return null;
      if (!trustedSessionId && batch.agentId.startsWith('orca-')) return null;
      return {
        ok: true,
        agentId: batch.agentId,
        agentLabel: batch.agentLabel || batch.agentId,
        host: 'orca',
        targetAddress: trustedSessionId ?? receipt?.sessionId ?? null,
        sessionId: trustedSessionId ?? receipt?.sessionId ?? null,
        environment: 'local',
        now: false,
      };
    }
    if (trustedSessionId && (receipt?.sessionId === trustedSessionId || batch.agentId === trustedSessionId)) {
      return {
        ok: true,
        agentId: batch.agentId,
        agentLabel: batch.agentLabel || batch.agentId,
        host: 'orca',
        targetAddress: trustedSessionId,
        sessionId: trustedSessionId,
        environment: 'local',
        now: false,
      };
    }
    return null;
  },
  authorizeCaller: authorizeOrcaBoundCaller,
});

export function createOrcaHostAdapter({
  execFileImpl = execFileAsync,
  orcaBin = 'orca',
  timeoutMs = 8000,
  maxConcurrent = ORCA_MAX_CONCURRENT_PROCESSES,
  listCacheTtlMs = ORCA_AGENT_LIST_CACHE_TTL_MS,
  realpathImpl,
  nowFn,
} = {}) {
  const cli = createOrcaCliOps({
    execFileImpl, orcaBin, timeoutMs, maxConcurrent, listCacheTtlMs, realpathImpl, nowFn,
  });
  const adapter = {
    name: 'orca',
    ...ORCA_ADAPTER_CAPABILITIES,
    limiter: cli.limiter, listCache: cli.listCache, listSessions: cli.listSessions,
    listWorktrees: cli.listWorktrees, resolveWorktree: cli.resolveWorktree,
    listProjectSessions: cli.listProjectSessions, waitForRequest: cli.waitForRequest, readSession: cli.readSession,
    async inspectSession({ sessionId, environment }) {
      const args = ['agent', 'show', sessionId, '--json'];
      if (environment) args.push('--environment', environment);
      try {
        const { stdout } = await cli.runExec(args, { timeout: timeoutMs });
        const data = tryParseJson(stdout);
        if (!data) {
          return { ok: true, verified: false };
        }
        if (data.ok === false) {
          return classifyOrcaError(new Error(data.error?.message ?? data.message ?? 'Orca show returned ok=false'), {
            phase: 'preflight',
            payload: data,
          });
        }
        const payload = isObject(data.result) ? data.result : data;
        const kind = payload.kind ?? payload.type ?? payload.agent?.kind ?? payload.agent?.type;
        if (kind === 'terminal' || payload.isTerminal === true) {
          return { ok: false, definiteNotSent: true, unconfirmed: false, reason: 'terminal_unsupported', message: '目标 Orca 会话为终端会话，不支持聊天唤醒' };
        }
        const places = Array.isArray(payload.places) ? payload.places : (Array.isArray(payload.panes) ? payload.panes : null);
        if (payload.open === false || payload.online === false || (places && places.length === 0)) {
          return { ok: false, definiteNotSent: true, unconfirmed: false, reason: 'offline', message: '目标 Orca 会话当前未打开或已离线' };
        }
        if (places && places.length > 0 && places.every(place => place?.kind === 'terminal' || place?.isTerminal === true)) {
          return { ok: false, definiteNotSent: true, unconfirmed: false, reason: 'terminal_unsupported', message: '目标 Orca 会话当前活动窗格为终端会话，不支持聊天唤醒' };
        }
        const mcpMissing = payload.hasMiyooMcp === false || payload.mcpAvailable === false
          || payload.capabilities?.mcp === false;
        const title = extractOrcaSessionTitle(payload, sessionId);
        return {
          ok: true,
          verified: true,
          ...(mcpMissing ? { hasMiyooMcp: false, connectionMode: 'orca-direct' } : {}),
          ...(title ? { title } : {}),
          data: payload,
        };
      } catch (error) {
        return classifyOrcaError(error, { phase: 'preflight' });
      }
    },

    async listSessionTitles({ environment, force = false } = {}) {
      const res = await cli.listSessions({ environment, force });
      if (!res.ok) return { ok: false, titles: null };
      const titles = new Map();
      for (const item of res.agents) {
        const rawId = item.orcaSessionId ?? item.sessionId ?? item.id;
        if (typeof rawId !== 'string' || !rawId.trim()) continue;
        const bareId = rawId.startsWith('orca_session_id:') ? rawId.slice('orca_session_id:'.length) : rawId;
        const title = extractOrcaSessionTitle(item, rawId) ?? null;
        titles.set(`orca_session_id:${bareId}`, title);
        titles.set(bareId, title);
      }
      return { ok: true, titles };
    },

    async send({ sessionId, text, environment, now = false, retryRequestId = null }) {
      const args = ['agent', 'send', sessionId, text, '--json'];
      if (now) args.push('--now');
      if (environment) args.push('--environment', environment);
      if (retryRequestId) {
        args.push('--retry-request', retryRequestId);
      }
      try {
        const { stdout } = await cli.runExec(args, { timeout: timeoutMs });
        const parsed = tryParseJson(stdout);
        const sendResult = parsed && isObject(parsed.result) ? parsed.result : parsed;
        const rawRequestId = sendResult?.requestId ?? sendResult?.request_id
          ?? sendResult?.receipt?.requestId ?? sendResult?.receipt?.request_id
          ?? sendResult?.mutation?.requestId ?? sendResult?.mutation?.request_id
          ?? (parsed && !isObject(parsed.result) ? parsed.id : sendResult?.id)
          ?? parsed?.receipt?.requestId ?? parsed?.mutation?.requestId ?? parsed?.error?.requestId ?? null;
        const requestId = typeof rawRequestId === 'string' && rawRequestId.trim()
          ? rawRequestId.trim()
          : null;
        const rawStatus = sendResult?.status ?? (parsed && !isObject(parsed.result) ? parsed.status : undefined);
        const normalizedStatus = typeof rawStatus === 'string' && rawStatus.trim() ? rawStatus.trim().toLowerCase() : null;
        const statusAccepted = !normalizedStatus || ['accepted', 'queued', 'delivered', 'ok'].includes(normalizedStatus);
        const hostAccepted = Boolean(parsed && parsed.ok !== false && sendResult?.accepted !== false
          && statusAccepted && (sendResult?.accepted === true || (normalizedStatus && statusAccepted)));
        if (parsed && parsed.ok === false) {
          const classified = classifyOrcaError(
            new Error(parsed.error?.message ?? parsed.message ?? 'Orca send returned ok=false'),
            { phase: 'send', isReplay: Boolean(retryRequestId), payload: parsed },
          );
          if (!classified.definiteNotSent && classified.unconfirmed && requestId) {
            return { ...classified, requestId };
          }
          return classified;
        }
        if (parsed && (sendResult?.accepted === false || !statusAccepted)) {
          return {
            ok: false, definiteNotSent: false, unconfirmed: true, requestId,
            ...(normalizedStatus ? { status: normalizedStatus } : {}),
            reason: typeof sendResult?.reason === 'string' && sendResult.reason.trim()
              ? sendResult.reason.trim()
              : (requestId ? 'delivery_unconfirmed' : 'receipt_missing'),
            message: sendResult?.message || (!statusAccepted
              ? `宿主返回未受理状态（${normalizedStatus}），暂未确认开始处理`
              : '对方已收到请求，但暂未确认开始处理'),
          };
        }
        if (!parsed || !requestId) {
          return {
            ok: false,
            definiteNotSent: false,
            unconfirmed: true,
            ...(hostAccepted ? { accepted: true, status: normalizedStatus ?? 'accepted' } : {}),
            requestId: null,
            reason: 'receipt_missing',
            message: '消息已发出，但暂未收到对方的确认回执',
          };
        }
        return {
          ok: true,
          accepted: true,
          status: normalizedStatus ?? 'accepted',
          requestId,
          raw: parsed,
        };
      } catch (error) {
        return classifyOrcaError(error, { phase: 'send', isReplay: Boolean(retryRequestId) });
      }
    },
    inspectTarget(routing) {
      return adapter.inspectSession({
        sessionId: routing?.targetAddress ?? routing?.sessionId,
        environment: routing?.environment,
      });
    },
    sendToTarget(routing, { text, retryRequestId = null } = {}) {
      return adapter.send({
        sessionId: routing?.targetAddress ?? routing?.sessionId,
        text,
        environment: routing?.environment ?? null,
        now: Boolean(routing?.now),
        retryRequestId,
      });
    },
  };
  return adapter;
}

export const createDefaultHostAdapter = createOrcaHostAdapter;

/**
 * 将自定义或简版宿主适配器包装为完整适配器能力视图：
 * 保留既有 `{ name, inspectSession, send }` 调用兼容，同时将默认 Orca 路由与身份规则隔离在适配器层内。
 */
export function resolveHostAdapter(hostAdapter) {
  const hasInspectTarget = typeof hostAdapter?.inspectTarget === 'function';
  const hasInspectSession = typeof hostAdapter?.inspectSession === 'function';
  const hasSendToTarget = typeof hostAdapter?.sendToTarget === 'function';
  const hasSend = typeof hostAdapter?.send === 'function';
  const cap = name => (
    typeof hostAdapter?.[name] === 'function'
      ? hostAdapter[name].bind(hostAdapter)
      : ORCA_ADAPTER_CAPABILITIES[name]
  );

  return {
    name: hostAdapter?.name ?? null,
    defaultHost: hostAdapter?.defaultHost ?? hostAdapter?.name ?? ORCA_ADAPTER_CAPABILITIES.defaultHost,
    canSend: Boolean(hostAdapter && (hasSendToTarget || hasSend)),
    canInspectTarget: Boolean(hostAdapter && (hasInspectTarget || hasInspectSession)),
    supportsHost(host) {
      if (typeof hostAdapter?.supportsHost === 'function') {
        return Boolean(hostAdapter.supportsHost(host));
      }
      return SUPPORTED_HOSTS.has(host) && (!hostAdapter?.name || hostAdapter.name === host);
    },
    isWakeableAgent: cap('isWakeableAgent'),
    resolveConnectedTarget: cap('resolveConnectedTarget'),
    resolveBatchBinding: cap('resolveBatchBinding'),
    hasTargetAddress: cap('hasTargetAddress'),
    getTargetCacheKey: cap('getTargetCacheKey'),
    matchesDeliveryReceipt: cap('matchesDeliveryReceipt'),
    buildReceiptTarget: cap('buildReceiptTarget'),
    canReplayDelivery: cap('canReplayDelivery'),
    deriveOwnerIdentity: cap('deriveOwnerIdentity'),
    extractOwnerAgentIds: cap('extractOwnerAgentIds'),
    canMatchBatchCandidate: cap('canMatchBatchCandidate'),
    matchBatchIdentity: cap('matchBatchIdentity'),
    authorizeCaller: cap('authorizeCaller'),
    inspectTarget(routing) {
      if (hasInspectTarget) return hostAdapter.inspectTarget(routing);
      if (hasInspectSession) {
        return hostAdapter.inspectSession({
          sessionId: routing?.targetAddress ?? routing?.sessionId,
          environment: routing?.environment,
        });
      }
      return Promise.resolve({ ok: true, verified: false });
    },
    sendToTarget(routing, { text, retryRequestId = null } = {}) {
      if (hasSendToTarget) {
        return hostAdapter.sendToTarget(routing, { text, retryRequestId });
      }
      return hostAdapter.send({
        sessionId: routing?.targetAddress ?? routing?.sessionId,
        text,
        environment: routing?.environment ?? null,
        now: Boolean(routing?.now),
        retryRequestId,
      });
    },
    canWaitForRequest: typeof hostAdapter?.waitForRequest === 'function',
    canReadSession: typeof hostAdapter?.readSession === 'function',
    waitForRequest: typeof hostAdapter?.waitForRequest === 'function' ? hostAdapter.waitForRequest.bind(hostAdapter) : null,
    readSession: typeof hostAdapter?.readSession === 'function' ? hostAdapter.readSession.bind(hostAdapter) : null,
    listSessions: typeof hostAdapter?.listSessions === 'function' ? hostAdapter.listSessions.bind(hostAdapter) : null,
    listProjectSessions: typeof hostAdapter?.listProjectSessions === 'function' ? hostAdapter.listProjectSessions.bind(hostAdapter) : null,
    resolveWorktree: typeof hostAdapter?.resolveWorktree === 'function' ? hostAdapter.resolveWorktree.bind(hostAdapter) : null,
  };
}

export function canReplayHostDelivery(receipt, {
  caller,
  host,
  sessionId,
  environment = null,
  now = false,
  payloadHash,
  textHash,
} = {}) {
  if (!receipt || typeof receipt.requestId !== 'string' || !receipt.requestId.trim()) return false;
  if (receipt.state === 'receipt_expired' || receipt.state === 'superseded') return false;
  if (typeof receipt.messageText !== 'string' || !receipt.textHash) return false;
  if (hashDeliveryText(receipt.messageText) !== receipt.textHash) return false;
  return (
    receipt.caller === caller
    && receipt.host === host
    && receipt.sessionId === sessionId
    && (receipt.environment ?? null) === (environment ?? null)
    && Boolean(receipt.now) === Boolean(now)
    && receipt.payloadHash === payloadHash
    && receipt.textHash === textHash
  );
}

async function ensureSafeProfileDeliveryFile(projectDir, profileDir) {
  if (!profileDir) return null;
  const projectReal = await realpath(projectDir);
  const parentDir = path.dirname(profileDir);
  const parentStat = await lstat(parentDir).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (parentStat?.isSymbolicLink()) {
    throw new Error('本机配置父目录禁止符号链接');
  }
  await mkdir(profileDir, { recursive: true, mode: 0o700 });
  const profileStat = await lstat(profileDir);
  if (profileStat.isSymbolicLink() || !profileStat.isDirectory()) {
    throw new Error('本机配置目录必须是普通目录');
  }
  const profileReal = await realpath(profileDir);
  if (within(projectReal, profileReal)) {
    throw new Error('本机配置目录不得位于项目仓库内');
  }
  const file = path.join(profileReal, 'change-deliveries.json');
  const fileStat = await lstat(file).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (fileStat && (fileStat.isSymbolicLink() || !fileStat.isFile())) {
    throw new Error('宿主投递回执文件必须是普通文件');
  }
  return file;
}

export async function readAllDeliveryReceipts({ projectDir, profileDir } = {}) {
  if (!profileDir) return {};
  const profileStat = await lstat(profileDir).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (!profileStat) return {};
  if (profileStat.isSymbolicLink() || !profileStat.isDirectory()) {
    throw new Error('本机配置目录必须是普通目录');
  }
  const projectReal = await realpath(projectDir);
  const profileReal = await realpath(profileDir);
  if (within(projectReal, profileReal)) {
    throw new Error('本机配置目录不得位于项目仓库内');
  }
  const file = path.join(profileReal, 'change-deliveries.json');
  const fileStat = await lstat(file).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (!fileStat) return {};
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    throw new Error('宿主投递回执文件必须是普通文件');
  }
  const { data } = await read(file);
  return isObject(data?.deliveries) ? data.deliveries : {};
}

export async function readDeliveryReceipt({ projectDir, profileDir, batchId }) {
  const file = await ensureSafeProfileDeliveryFile(projectDir, profileDir);
  if (!file) return null;
  try {
    const { data } = await read(file);
    return isObject(data?.deliveries) ? (data.deliveries[batchId] ?? null) : null;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function saveDeliveryReceipt({ projectDir, profileDir, projectId, receipt }) {
  const file = await ensureSafeProfileDeliveryFile(projectDir, profileDir);
  if (!file) return null;
  const mutate = doc => {
    if (doc.projectId && doc.projectId !== projectId) {
      throw new Error('投递回执文件的 projectId 与当前项目不一致');
    }
    doc.projectId = projectId;
    doc.deliveries ??= {};
    // 在账本锁内判断，包括 ETag 冲突后的每次重试。旧的发送意图或合并通知不能覆盖接单、完成或废止记录。
    if (['sending', 'notified'].includes(receipt.state) && ['acked', 'done', 'superseded'].includes(doc.deliveries[receipt.batchId]?.state)) return;
    doc.deliveries[receipt.batchId] = receipt;
  };
  for (let attempt = 0; attempt < 8; attempt++) {
    let existing = null;
    try {
      existing = await read(file);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    try {
      if (!existing) {
        const fresh = { schema: SCHEMA_VERSION, projectId, deliveries: { [receipt.batchId]: receipt } };
        return await write(file, fresh, { expectedEtag: null });
      }
      return await patch(file, mutate, { expectedEtag: existing.etag });
    } catch (error) {
      if (error instanceof StoreError && error.code === 'ETAG_CONFLICT' && attempt < 7) continue;
      throw error;
    }
  }
  throw new Error('保存宿主投递回执冲突重试耗尽');
}

export async function markDeliveryBatchesRead({
  projectDir,
  profileDir,
  projectId,
  batches = [],
  readAt = new Date().toISOString(),
}) {
  const targetBatches = (batches ?? []).filter(batch => batch && typeof batch.batchId === 'string' && batch.batchId);
  if (!profileDir || !targetBatches.length) return null;
  const file = await ensureSafeProfileDeliveryFile(projectDir, profileDir);
  if (!file) return null;

  const applyReadAt = doc => {
    if (doc.projectId && doc.projectId !== projectId) {
      throw new Error('投递回执文件的 projectId 与当前项目不一致');
    }
    doc.projectId = projectId;
    doc.deliveries ??= {};
    let changed = false;
    for (const batch of targetBatches) {
      const existing = doc.deliveries[batch.batchId];
      if (existing) {
        if (!existing.readAt) {
          doc.deliveries[batch.batchId] = { ...existing, readAt };
          changed = true;
        }
      } else {
        doc.deliveries[batch.batchId] = {
          batchId: batch.batchId,
          agentId: batch.agentId ?? null,
          state: 'notified',
          readAt,
          createdAt: batch.frozenAt ?? readAt,
          updatedAt: readAt,
        };
        changed = true;
      }
    }
    return changed;
  };

  for (let attempt = 0; attempt < 8; attempt++) {
    let existing = null;
    try {
      existing = await read(file);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    try {
      if (!existing) {
        const fresh = { schema: SCHEMA_VERSION, projectId, deliveries: {} };
        applyReadAt(fresh);
        return await write(file, fresh, { expectedEtag: null });
      }
      const needsWrite = targetBatches.some(batch => !existing.data?.deliveries?.[batch.batchId]?.readAt);
      if (!needsWrite) return existing;
      return await patch(file, doc => {
        applyReadAt(doc);
      }, { expectedEtag: existing.etag });
    } catch (error) {
      if (error instanceof StoreError && error.code === 'ETAG_CONFLICT' && attempt < 7) continue;
      throw error;
    }
  }
  throw new Error('标记批次已读时间戳冲突重试耗尽');
}
