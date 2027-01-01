// @ts-check
import { sanitizeDisplayName } from '../collab/presence.mjs';
import { isPlainObject as isObject } from '../kernel/runtime-utils.mjs';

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
const VALID_AGENT_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const VALID_ENV_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const FORBIDDEN_BINDING_KEYS = new Set([
  'command', 'cmd', 'shell', 'exec', 'url', 'webhook', 'webhookUrl',
  'endpoint', 'origin', 'token', 'secret', 'password', 'credentials',
]);

export const sanitizeSessionTitle = (/** @type {unknown} */ value, maxLen = 60) => sanitizeDisplayName(value, maxLen);

/**
 * 从 `orca agent show --json` 载荷中提取受信任会话标题。
 */
export function extractOrcaSessionTitle(/** @type {any} */ payload, /** @type {string | null} */ sessionId = null) {
  if (!isObject(payload)) return null;
  const root = isObject(payload.result) ? payload.result : payload;
  const places = Array.isArray(root.places) ? root.places : (Array.isArray(root.panes) ? root.panes : []);
  const bareId = typeof sessionId === 'string' && sessionId.startsWith('orca_session_id:')
    ? sessionId.slice('orca_session_id:'.length)
    : sessionId;
  const hit = bareId ? places.find((/** @type {any} */ p) => isObject(p) && (p.orcaSessionId === sessionId || p.orcaSessionId === bareId)) : null;
  const candidates = [root.title, root.agent?.title, root.session?.title, hit?.title, ...places.map((/** @type {any} */ p) => (isObject(p) ? p.title : null))];
  for (const raw of candidates) {
    const cleaned = sanitizeSessionTitle(raw, 60);
    if (cleaned) return cleaned;
  }
  return null;
}

/** @param {any} value @returns {string | null} */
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

/** @returns {{ ok: true, bindings: any } | { ok: false, reason: string, message: string }} */
function getRawBindings(/** @type {any} */ profile) {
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

/** @returns {{ ok: true, agentId: string, agentLabel: string, host: string, sessionId: string | null, environment: 'local' | null, now: boolean } | { ok: false, agentId?: string, reason: string, message: string }} */
function validateBindingCandidate(/** @type {any} */ candidate, /** @type {string | null} */ fallbackAgentId = null) {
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
 */
/** @param {{ profile?: any, projectId?: string, serviceId?: string | null, sceneId?: string | null, includeDefault?: boolean }} [opts] @returns {{ ok: true, agentId: string, agentLabel: string, host: string, sessionId: string | null, environment: 'local' | null, now: boolean } | { ok: false, agentId?: string, reason: string, message: string }} */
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
/** @param {{ profile?: any, projectId?: string, items?: any[], serviceId?: string | null, includeDefault?: boolean }} [opts] @returns {{ ok: true, agentId: string, agentLabel: string, host: string, sessionId: string | null, environment: 'local' | null, now: boolean } | { ok: false, agentId?: string, reason: string, message: string }} */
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
/** @param {{ profile?: any, projectId?: string }} [opts] @returns {{ ok: true, agents: Map<string, any> } | { ok: false, reason: string, message: string, agents: Map<string, any> }} */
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

  /** @type {any[]} */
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

export function resolveOrcaConnectedTarget(/** @type {any} */ agent) {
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

/** @param {{ profile?: any, projectId?: string, agentId?: any, trustedCaller?: any, dynamicMatch?: any }} [opts] */
export function authorizeOrcaBoundCaller({ profile, projectId, agentId, trustedCaller, dynamicMatch = null } = {}) {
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

  if (trustedAgentId && agentId !== undefined && agentId !== null && String(agentId).trim() && String(agentId).trim() !== trustedAgentId) {
    return {
      ok: false,
      status: 403,
      code: 'AGENT_IDENTITY_MISMATCH',
      message: `调用参数 agentId (${agentId}) 与受信任启动身份 (${trustedAgentId}) 不一致`,
    };
  }

  const collected = collectBoundAgents({ profile, projectId });
  if (!collected.ok) {
    if (dynamicMatch) {
      if (agentId !== undefined && agentId !== null && String(agentId).trim() && String(agentId).trim() !== dynamicMatch.agentId && String(agentId).trim() !== trustedAgentId) {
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
    if (dynamicMatch?.delegated === true) {
      return { ok: true, agent: dynamicMatch };
    }
    const bound = collected.agents.get(trustedAgentId);
    if (!bound) {
      if (dynamicMatch) return { ok: true, agent: dynamicMatch };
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

  /** @type {any[]} */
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
  if (dynamicMatch) return { ok: true, agent: dynamicMatch };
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
