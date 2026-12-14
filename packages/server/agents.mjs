import { ORCA_SESSION_ID_RE } from './host-wakeup.mjs';
import { validAgentId } from './presence.mjs';

export const AGENT_HEARTBEAT_INTERVAL_MS = 20_000;
export const AGENT_DEFAULT_TTL_MS = 60_000;
const MAX_AGENTS = 32;
const MAX_BYTES = 16 * 1024;
const AGENT_PALETTE = ['#C83722', '#F1A99E', '#B2A51C', '#4B8B32', '#147E72', '#435AA8'];
const ALLOWED_FIELDS = ['agentId', 'agentType', 'name', 'sessionId', 'projectId', 'ttlMs'];

class AgentRegistryError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function chars(value, min, max) {
  return typeof value === 'string' && [...value].length >= min && [...value].length <= max;
}

function pickColor(agentId) {
  let hash = 2166136261;
  for (const ch of agentId) {
    hash = Math.imul(hash ^ ch.codePointAt(0), 16777619);
  }
  return AGENT_PALETTE[(hash >>> 0) % AGENT_PALETTE.length];
}

function validateAgentInput(input, expectedProjectId) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !ALLOWED_FIELDS.includes(k))) {
    throw new AgentRegistryError(422, 'Agent 登记字段无效');
  }
  const { agentId, agentType, name, sessionId, projectId, ttlMs = AGENT_DEFAULT_TTL_MS } = input;
  if (!validAgentId(agentId)) {
    throw new AgentRegistryError(422, 'Agent ID 无效');
  }
  if (expectedProjectId && projectId !== undefined && projectId !== expectedProjectId) {
    throw new AgentRegistryError(403, 'Agent 所属项目与当前画布项目不一致');
  }
  if (agentType !== undefined && (!chars(agentType, 1, 64) || !agentType.trim())) {
    throw new AgentRegistryError(422, 'Agent 类型无效');
  }
  if (name !== undefined && (!chars(name, 1, 40) || !name.trim())) {
    throw new AgentRegistryError(422, 'Agent 名称无效');
  }
  if (sessionId !== undefined && sessionId !== null && (typeof sessionId !== 'string' || !ORCA_SESSION_ID_RE.test(sessionId))) {
    throw new AgentRegistryError(422, 'Orca 会话 ID 无效');
  }
  if (!Number.isInteger(ttlMs) || ttlMs < 5000 || ttlMs > 120_000) {
    throw new AgentRegistryError(422, '心跳超时 TTL 无效');
  }
  const cleanType = agentType?.trim() || null;
  const cleanName = name?.trim() || cleanType || agentId.slice(0, 40);
  return {
    agentId,
    agentType: cleanType,
    name: cleanName,
    sessionId: sessionId ?? null,
    ttlMs,
  };
}

function toPublicAgent(entry) {
  return {
    agentId: entry.agentId,
    agentType: entry.agentType,
    name: entry.name,
    color: entry.color,
    canWake: Boolean(entry.sessionId),
    lastBoardId: entry.lastBoardId ?? null,
    lastSceneId: entry.lastSceneId ?? null,
    connectedAt: entry.connectedAt,
  };
}

export function createAgentRegistry(broadcast = () => {}, { expectedProjectId = null } = {}) {
  const agents = new Map();

  function prune(now = Date.now()) {
    let changed = false;
    for (const [id, entry] of agents) {
      if (entry.expiresAt <= now) {
        if (agents.delete(id)) changed = true;
      }
    }
    return changed;
  }

  function snapshot() {
    const now = Date.now();
    return {
      agents: [...agents.values()]
        .filter(entry => entry.expiresAt > now)
        .map(toPublicAgent),
    };
  }

  const timer = setInterval(() => {
    if (prune(Date.now())) broadcast(snapshot());
  }, 2000).unref();

  return {
    snapshot,
    prune,
    listRoutingCandidates() {
      const now = Date.now();
      return [...agents.values()].filter(entry => entry.expiresAt > now);
    },
    getRoutingCandidate(agentId) {
      const now = Date.now();
      const entry = agents.get(agentId);
      if (!entry || entry.expiresAt <= now) return null;
      return entry;
    },
    upsert(input) {
      const validated = validateAgentInput(input, expectedProjectId);
      const now = Date.now();
      prune(now);
      const existing = agents.get(validated.agentId);
      if (!existing && agents.size >= MAX_AGENTS) {
        throw new AgentRegistryError(429, '已连接 Agent 已达上限');
      }
      const next = {
        agentId: validated.agentId,
        agentType: validated.agentType ?? existing?.agentType ?? null,
        name: validated.name,
        color: existing?.color ?? pickColor(validated.agentId),
        sessionId: validated.sessionId ?? existing?.sessionId ?? null,
        lastBoardId: existing?.lastBoardId ?? null,
        lastSceneId: existing?.lastSceneId ?? null,
        connectedAt: existing?.connectedAt ?? new Date(now).toISOString(),
        expiresAt: now + validated.ttlMs,
      };
      agents.set(validated.agentId, next);
      const changed = !existing
        || existing.name !== next.name
        || existing.agentType !== next.agentType
        || Boolean(existing.sessionId) !== Boolean(next.sessionId);
      if (changed) broadcast(snapshot());
      return toPublicAgent(next);
    },
    recordActivity(agentId, { boardId = null, sceneId = null } = {}) {
      if (!agentId || (!boardId && !sceneId)) return false;
      const entry = agents.get(agentId);
      if (!entry || entry.expiresAt <= Date.now()) return false;
      const nextBoard = boardId ?? entry.lastBoardId;
      const nextScene = sceneId ?? entry.lastSceneId;
      if (nextBoard === entry.lastBoardId && nextScene === entry.lastSceneId) return false;
      entry.lastBoardId = nextBoard;
      entry.lastSceneId = nextScene;
      broadcast(snapshot());
      return true;
    },
    remove(id) {
      if (!validAgentId(id)) {
        throw new AgentRegistryError(422, 'Agent ID 无效');
      }
      const existed = agents.delete(id);
      if (existed) broadcast(snapshot());
      return existed;
    },
    close() {
      clearInterval(timer);
      agents.clear();
    },
  };
}

async function readBody(request) {
  if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(request.headers['content-type'] ?? '')) {
    throw new AgentRegistryError(415, '请求体必须是 application/json');
  }
  const tooLarge = () => new AgentRegistryError(413, 'Agent 登记请求体超过 16 KiB');
  if (Number(request.headers['content-length']) > MAX_BYTES) throw tooLarge();
  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > MAX_BYTES) throw tooLarge();
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new AgentRegistryError(422, '请求体不是有效的 UTF-8 JSON');
  }
}

export async function handleAgents(registry, request, pathname, origin) {
  const collection = pathname === '/api/agents';
  const allow = collection ? 'GET, POST' : 'DELETE';
  try {
    if (collection && request.method === 'GET') {
      return { status: 200, body: registry.snapshot() };
    }
    if (!allow.split(', ').includes(request.method)) {
      return { status: 405, body: { message: '请求方法不受支持' }, headers: { Allow: allow } };
    }
    if (request.headers.origin !== undefined && request.headers.origin !== origin) {
      throw new AgentRegistryError(403, 'Origin 不匹配');
    }
    if (collection) {
      const agent = registry.upsert(await readBody(request));
      return { status: 200, body: { ok: true, agent } };
    }
    let rawId = pathname.slice('/api/agents/'.length);
    try {
      rawId = decodeURIComponent(rawId);
    } catch {
      throw new AgentRegistryError(422, 'Agent ID 编码无效');
    }
    registry.remove(rawId);
    return { status: 200, body: { ok: true } };
  } catch (error) {
    if (!(error instanceof AgentRegistryError)) throw error;
    return {
      status: error.status,
      body: { message: error.message },
      headers: error.status === 413 ? { Connection: 'close' } : undefined,
    };
  }
}
