import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { expectedOrcaAgentId, ORCA_SESSION_ID_RE, sanitizeSessionTitle } from './host-wakeup.mjs';
import { sanitizeDisplayName, validAgentId } from './presence.mjs';

export { expectedOrcaAgentId };

export const AGENT_HEARTBEAT_INTERVAL_MS = 20_000;
export const AGENT_DEFAULT_TTL_MS = 60_000;
const MAX_AGENTS = 32;
const MAX_BYTES = 16 * 1024;
const AGENT_PALETTE = ['#C83722', '#D96B5C', '#B2A51C', '#4B8B32', '#147E72', '#435AA8'];
const ALLOWED_FIELDS = ['agentId', 'agentType', 'name', 'sessionId', 'sessionTitle', 'title', 'projectId', 'ttlMs'];

class AgentRegistryError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function chars(value, min, max) {
  return typeof value === 'string' && [...value].length >= min && [...value].length <= max;
}

function validLeaseToken(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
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
  const { agentId, agentType, name, sessionId, sessionTitle, title, projectId, ttlMs = AGENT_DEFAULT_TTL_MS } = input;
  if (!validAgentId(agentId)) {
    throw new AgentRegistryError(422, 'Agent ID 无效');
  }
  if (expectedProjectId && projectId !== undefined && projectId !== expectedProjectId) {
    throw new AgentRegistryError(403, 'Agent 所属项目与当前画布项目不一致');
  }
  const cleanType = agentType === undefined ? null : sanitizeDisplayName(agentType, 64);
  if (agentType !== undefined && (!chars(agentType, 1, 64) || !cleanType)) {
    throw new AgentRegistryError(422, 'Agent 类型无效');
  }
  const cleanNameInput = name === undefined ? null : sanitizeDisplayName(name, 40);
  if (name !== undefined && (!chars(name, 1, 40) || !cleanNameInput)) {
    throw new AgentRegistryError(422, 'Agent 名称无效');
  }
  if (sessionId !== undefined && sessionId !== null && (typeof sessionId !== 'string' || !ORCA_SESSION_ID_RE.test(sessionId))) {
    throw new AgentRegistryError(422, 'Orca 会话 ID 无效');
  }
  if ((sessionTitle !== undefined && sessionTitle !== null && typeof sessionTitle !== 'string')
    || (title !== undefined && title !== null && typeof title !== 'string')) {
    throw new AgentRegistryError(422, 'Agent 会话标题无效');
  }
  if (!Number.isInteger(ttlMs) || ttlMs < 5000 || ttlMs > 120_000) {
    throw new AgentRegistryError(422, '心跳超时 TTL 无效');
  }
  const cleanName = cleanNameInput || cleanType || agentId.slice(0, 40);
  const cleanSessionTitle = sanitizeSessionTitle(sessionTitle ?? title, 60);
  return {
    agentId,
    agentType: cleanType,
    name: cleanName,
    sessionId: sessionId ?? null,
    sessionTitle: cleanSessionTitle,
    ttlMs,
  };
}

function pushRecentId(list, value, max = 32) {
  if (!value) return Array.isArray(list) ? list : [];
  const prev = Array.isArray(list) ? list : [];
  if (prev[0] === value) return prev;
  return [value, ...prev.filter(item => item !== value)].slice(0, max);
}

function toPublicAgent(entry) {
  return {
    agentId: entry.agentId,
    agentType: entry.agentType,
    name: entry.name,
    color: entry.color,
    canWake: Boolean(entry.sessionId),
    sessionTitle: entry.sessionTitle ?? null,
    lastBoardId: entry.lastBoardId ?? null,
    lastSceneId: entry.lastSceneId ?? null,
    recentBoardIds: Array.isArray(entry.recentBoardIds) ? [...entry.recentBoardIds] : [],
    recentSceneIds: Array.isArray(entry.recentSceneIds) ? [...entry.recentSceneIds] : [],
    connectedAt: entry.connectedAt,
  };
}

export function createAgentRegistry(broadcast = () => {}, {
  expectedProjectId = null,
  onRemove = null,
  resolveSessionTitle = null,
  resolveSessionTitles = null,
  hasActiveClients = null,
  sessionTitleTtlMs = 120_000,
  sessionTitleErrorTtlMs = 30_000,
  sessionTitleRefreshIntervalMs = 15_000,
  sessionTitleRefreshMinIntervalMs = 3_000,
} = {}) {
  const agents = new Map();
  const sessionTitleCache = new Map();
  let batchRefreshInFlight = null;
  let lastBatchRefreshAt = 0;

  function scheduleSessionTitleLookup(agentId, sessionId) {
    if (!sessionId || typeof resolveSessionTitle !== 'function') return;
    const cached = sessionTitleCache.get(sessionId);
    if (cached?.inFlight) return;
    const ttl = cached?.title ? sessionTitleTtlMs : sessionTitleErrorTtlMs;
    if (cached && (Date.now() - cached.fetchedAt) < ttl) return;

    let lookupPromise;
    try {
      lookupPromise = Promise.resolve(resolveSessionTitle({ sessionId, agentId }));
    } catch {
      lookupPromise = Promise.resolve(null);
    }
    const inFlight = lookupPromise
      .then(rawTitle => sanitizeSessionTitle(rawTitle, 60))
      .catch(() => null)
      .then(resolvedTitle => {
        sessionTitleCache.set(sessionId, {
          title: resolvedTitle || null,
          fetchedAt: Date.now(),
          inFlight: null,
        });
        const current = agents.get(agentId);
        if (!current || current.sessionId !== sessionId) return;
        const nextTitle = resolvedTitle || current.sessionTitle || null;
        if (nextTitle !== (current.sessionTitle ?? null)) {
          current.sessionTitle = nextTitle;
          broadcast(snapshot());
        }
      });

    sessionTitleCache.set(sessionId, {
      title: cached?.title ?? null,
      fetchedAt: cached?.fetchedAt ?? 0,
      inFlight,
    });
  }

  function prune(now = Date.now()) {
    let changed = false;
    for (const [id, entry] of agents) {
      if (entry.expiresAt <= now) {
        if (agents.delete(id)) {
          changed = true;
          onRemove?.(id);
        }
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

  async function refreshSessionTitles({ force = false } = {}) {
    const now = Date.now();
    const pruned = prune(now);
    const targets = [...agents.values()].filter(entry => entry.expiresAt > now && entry.sessionId);
    if (!targets.length) {
      if (pruned) broadcast(snapshot());
      return { ok: true, changed: false };
    }
    if (batchRefreshInFlight) return batchRefreshInFlight;
    if (!force && (now - lastBatchRefreshAt) < sessionTitleRefreshMinIntervalMs) {
      if (pruned) broadcast(snapshot());
      return { ok: true, changed: false, throttled: true };
    }
    lastBatchRefreshAt = now;
    const run = (async () => {
      let changed = pruned;
      const fetchedAt = Date.now();
      if (typeof resolveSessionTitles === 'function') {
        const titles = await Promise.resolve(resolveSessionTitles({ force })).catch(() => null);
        if (titles && typeof titles === 'object') {
          for (const target of targets) {
            const hasKey = titles instanceof Map
              ? titles.has(target.sessionId)
              : Object.hasOwn(titles, target.sessionId);
            if (!hasKey) continue;
            const raw = titles instanceof Map ? titles.get(target.sessionId) : titles[target.sessionId];
            const nextTitle = sanitizeSessionTitle(raw, 60) || null;
            sessionTitleCache.set(target.sessionId, { title: nextTitle, fetchedAt, inFlight: null });
            const current = agents.get(target.agentId);
            if (current && current.sessionId === target.sessionId && (current.sessionTitle ?? null) !== nextTitle) {
              current.sessionTitle = nextTitle;
              changed = true;
            }
          }
        }
      } else if (typeof resolveSessionTitle === 'function') {
        await Promise.all(targets.map(async target => {
          const raw = await Promise.resolve(resolveSessionTitle({
            sessionId: target.sessionId,
            agentId: target.agentId,
          })).catch(() => null);
          const nextTitle = sanitizeSessionTitle(raw, 60) || null;
          sessionTitleCache.set(target.sessionId, { title: nextTitle, fetchedAt, inFlight: null });
          const current = agents.get(target.agentId);
          if (current && current.sessionId === target.sessionId && nextTitle && (current.sessionTitle ?? null) !== nextTitle) {
            current.sessionTitle = nextTitle;
            changed = true;
          }
        }));
      }
      if (changed) broadcast(snapshot());
      return { ok: true, changed };
    })();
    batchRefreshInFlight = run.finally(() => {
      batchRefreshInFlight = null;
    });
    return batchRefreshInFlight;
  }

  const titleRefreshTimer = sessionTitleRefreshIntervalMs > 0
    && (typeof resolveSessionTitles === 'function' || typeof resolveSessionTitle === 'function')
    ? setInterval(() => {
      if (typeof hasActiveClients === 'function' && !hasActiveClients()) return;
      const now = Date.now();
      const hasSessionAgents = [...agents.values()].some(entry => entry.expiresAt > now && entry.sessionId);
      if (!hasSessionAgents) return;
      void refreshSessionTitles();
    }, sessionTitleRefreshIntervalMs).unref()
    : null;

  function evictSessionless() {
    let victimId = null;
    let earliestExpiry = Infinity;
    for (const [id, entry] of agents) {
      if (!entry.sessionId && entry.expiresAt < earliestExpiry) {
        earliestExpiry = entry.expiresAt;
        victimId = id;
      }
    }
    if (!victimId) return false;
    const deleted = agents.delete(victimId);
    if (deleted) onRemove?.(victimId);
    return deleted;
  }

  function register(input, { leaseToken = null, requireLease = false, allowCustomSession = false, boundAgent = null } = {}) {
    const validated = validateAgentInput(input, expectedProjectId);
    const now = Date.now();
    const pruned = prune(now);
    const fail = (status, message) => {
      if (pruned) broadcast(snapshot());
      throw new AgentRegistryError(status, message);
    };

    let customSessionAllowed = Boolean(allowCustomSession);
    if (boundAgent) {
      if (!boundAgent.ok) {
        fail(403, boundAgent.message || '该 Agent ID 在 profile.json 中的绑定无效，拒绝登记');
      }
      if (boundAgent.sessionId) {
        if (validated.sessionId !== boundAgent.sessionId) {
          fail(403, '已绑定在 profile.json 的 Agent ID 只能使用其绑定会话登记');
        }
        customSessionAllowed = true;
      }
    }

    if (validated.sessionId) {
      if (validated.agentId !== expectedOrcaAgentId(validated.sessionId) && !customSessionAllowed) {
        fail(403, '会话型 Agent ID 与 Orca 会话身份不匹配');
      }
      for (const [id, entry] of agents) {
        if (id !== validated.agentId && entry.sessionId && entry.sessionId === validated.sessionId) {
          fail(409, '该 Orca 会话已被其他 Agent 占用');
        }
      }
    } else if (validated.agentId.startsWith('orca-')) {
      fail(422, 'orca- 前缀的 Agent ID 必须提供对应的 Orca 会话 ID');
    }

    let evicted = false;
    const existing = agents.get(validated.agentId);
    if (existing) {
      if (existing.sessionId !== validated.sessionId) {
        fail(409, '已存在且未过期的 Agent 不允许更换 Orca 会话，请先注销或等待过期');
      }
      if ((requireLease || leaseToken !== null) && !validLeaseToken(leaseToken, existing.leaseToken)) {
        fail(403, 'Agent 租约令牌缺失或无效');
      }
    } else if (agents.size >= MAX_AGENTS) {
      if (validated.sessionId && evictSessionless()) {
        evicted = true;
      } else {
        fail(429, '已连接 Agent 已达上限');
      }
    }

    const nextLeaseToken = existing?.leaseToken ?? randomBytes(24).toString('hex');
    const cachedTitle = validated.sessionId ? (sessionTitleCache.get(validated.sessionId)?.title ?? null) : null;
    const next = {
      agentId: validated.agentId,
      agentType: validated.agentType ?? existing?.agentType ?? null,
      name: validated.name,
      color: existing?.color ?? pickColor(validated.agentId),
      sessionId: validated.sessionId,
      sessionTitle: validated.sessionTitle ?? existing?.sessionTitle ?? cachedTitle ?? null,
      lastBoardId: existing?.lastBoardId ?? null,
      lastSceneId: existing?.lastSceneId ?? null,
      recentBoardIds: Array.isArray(existing?.recentBoardIds) ? [...existing.recentBoardIds] : [],
      recentSceneIds: Array.isArray(existing?.recentSceneIds) ? [...existing.recentSceneIds] : [],
      connectedAt: existing?.connectedAt ?? new Date(now).toISOString(),
      expiresAt: now + validated.ttlMs,
      leaseToken: nextLeaseToken,
    };
    agents.set(validated.agentId, next);
    const changed = pruned
      || evicted
      || !existing
      || existing.name !== next.name
      || existing.agentType !== next.agentType
      || (existing.sessionTitle ?? null) !== (next.sessionTitle ?? null)
      || Boolean(existing.sessionId) !== Boolean(next.sessionId);
    if (changed) broadcast(snapshot());
    if (validated.sessionId && !validated.sessionTitle) {
      scheduleSessionTitleLookup(validated.agentId, validated.sessionId);
    }
    return { agent: toPublicAgent(next), leaseToken: nextLeaseToken };
  }

  return {
    snapshot,
    prune,
    listRoutingCandidates() {
      const now = Date.now();
      return [...agents.values()].filter(entry => entry.expiresAt > now).map(entry => ({
        agentId: entry.agentId,
        agentType: entry.agentType,
        name: entry.name,
        color: entry.color,
        sessionId: entry.sessionId,
        sessionTitle: entry.sessionTitle ?? null,
        lastBoardId: entry.lastBoardId ?? null,
        lastSceneId: entry.lastSceneId ?? null,
        recentBoardIds: Array.isArray(entry.recentBoardIds) ? [...entry.recentBoardIds] : [],
        recentSceneIds: Array.isArray(entry.recentSceneIds) ? [...entry.recentSceneIds] : [],
        connectedAt: entry.connectedAt,
      }));
    },
    getRoutingCandidate(agentId) {
      const now = Date.now();
      const entry = agents.get(agentId);
      if (!entry || entry.expiresAt <= now) return null;
      return entry;
    },
    getByLeaseToken(leaseToken) {
      if (typeof leaseToken !== 'string' || !leaseToken) return null;
      const now = Date.now();
      for (const entry of agents.values()) {
        if (entry.expiresAt > now && validLeaseToken(leaseToken, entry.leaseToken)) {
          return toPublicAgent(entry);
        }
      }
      return null;
    },
    register,
    upsert(input, options) {
      return register(input, options).agent;
    },
    recordActivity(agentId, { boardId = null, sceneId = null } = {}) {
      if (!agentId || (!boardId && !sceneId)) return false;
      const entry = agents.get(agentId);
      if (!entry || entry.expiresAt <= Date.now()) return false;
      const nextBoard = boardId ?? entry.lastBoardId;
      const nextScene = sceneId ?? entry.lastSceneId;
      const prevBoards = Array.isArray(entry.recentBoardIds) ? entry.recentBoardIds : [];
      const prevScenes = Array.isArray(entry.recentSceneIds) ? entry.recentSceneIds : [];
      const nextBoards = boardId ? pushRecentId(prevBoards, boardId) : prevBoards;
      const nextScenes = sceneId ? pushRecentId(prevScenes, sceneId) : prevScenes;
      const boardChanged = nextBoards.length !== prevBoards.length || nextBoards[0] !== prevBoards[0];
      const sceneChanged = nextScenes.length !== prevScenes.length || nextScenes[0] !== prevScenes[0];
      if (nextBoard === entry.lastBoardId && nextScene === entry.lastSceneId && !boardChanged && !sceneChanged) return false;
      entry.lastBoardId = nextBoard;
      entry.lastSceneId = nextScene;
      entry.recentBoardIds = nextBoards;
      entry.recentSceneIds = nextScenes;
      broadcast(snapshot());
      return true;
    },
    remove(id, { leaseToken = null, requireLease = false } = {}) {
      if (!validAgentId(id)) {
        throw new AgentRegistryError(422, 'Agent ID 无效');
      }
      const pruned = prune(Date.now());
      const existing = agents.get(id);
      if (!existing) {
        if (pruned) broadcast(snapshot());
        return false;
      }
      if ((requireLease || leaseToken !== null) && !validLeaseToken(leaseToken, existing.leaseToken)) {
        if (pruned) broadcast(snapshot());
        throw new AgentRegistryError(403, 'Agent 租约令牌缺失或无效');
      }
      const existed = agents.delete(id);
      if (existed) onRemove?.(id);
      if (existed || pruned) broadcast(snapshot());
      return existed;
    },
    refreshSessionTitles,
    close() {
      clearInterval(timer);
      if (titleRefreshTimer) clearInterval(titleRefreshTimer);
      agents.clear();
      sessionTitleCache.clear();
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

export async function handleAgents(registry, request, pathname, origin, { allowCustomSession = null, resolveBoundAgent = null } = {}) {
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
    const rawToken = request.headers['x-miyoo-agent-token'];
    const leaseToken = typeof rawToken === 'string' ? rawToken : null;
    if (collection) {
      const body = await readBody(request);
      const boundAgent = typeof body?.agentId === 'string' && typeof resolveBoundAgent === 'function'
        ? await resolveBoundAgent(body.agentId)
        : null;
      const allowed = body?.sessionId && typeof allowCustomSession === 'function'
        ? Boolean(await allowCustomSession(body?.agentId, body?.sessionId))
        : false;
      const { agent, leaseToken: issuedToken } = registry.register(body, {
        leaseToken,
        requireLease: true,
        allowCustomSession: allowed,
        boundAgent,
      });
      return { status: 200, body: { ok: true, agent, leaseToken: issuedToken } };
    }
    let rawId = pathname.slice('/api/agents/'.length);
    try {
      rawId = decodeURIComponent(rawId);
    } catch {
      throw new AgentRegistryError(422, 'Agent ID 编码无效');
    }
    registry.remove(rawId, { leaseToken, requireLease: true });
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
