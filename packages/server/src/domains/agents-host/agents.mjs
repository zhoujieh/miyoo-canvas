// @ts-check
import { disposeQuietly } from '@miyoo/schema/errors';
import {
  entryMatchesLeaseToken,
  getEntryActiveSessionIds,
  isBotAgentId,
  parseCustomSessionAuth,
  prepareRegistrationLease,
  pruneEntrySessions,
  removeBotSessionLease,
} from './bot-session-leases.mjs';
import { resolveBotAvatarUrlForAgent } from './host-bots.mjs';
import { expectedOrcaAgentId, ORCA_SESSION_ID_RE, sanitizeSessionTitle } from './host-wakeup.mjs';
import { authorizeLocalProtectedRequest } from '../security-public/local-trust-auth.mjs';
import { sanitizeDisplayName, validAgentId } from '../collab/presence.mjs';
import { readJsonBody } from '../kernel/runtime-utils.mjs';

export { expectedOrcaAgentId, isBotAgentId };

export const AGENT_DEFAULT_TTL_MS = 60_000;
const MAX_AGENTS = 32;
const MAX_BYTES = 16 * 1024;
const AGENT_PALETTE = ['#C83722', '#D96B5C', '#B2A51C', '#4B8B32', '#147E72', '#435AA8'];
const ALLOWED_FIELDS = ['agentId', 'agentType', 'name', 'sessionId', 'sessionTitle', 'title', 'projectId', 'ttlMs'];

class AgentRegistryError extends Error {
  /** @param {number} status @param {string} message */
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function chars(/** @type {unknown} */ value, /** @type {number} */ min, /** @type {number} */ max) {
  return typeof value === 'string' && [...value].length >= min && [...value].length <= max;
}

/** @param {any} entry @param {number} now */
function toRoutingCandidate(entry, now) {
  return {
    agentId: entry.agentId,
    agentType: entry.agentType,
    name: entry.name,
    color: entry.color,
    sessionId: entry.sessionId,
    activeSessionIds: getEntryActiveSessionIds(entry, now),
    sessionTitle: entry.sessionTitle ?? null,
    lastBoardId: entry.lastBoardId ?? null,
    lastSceneId: entry.lastSceneId ?? null,
    recentBoardIds: Array.isArray(entry.recentBoardIds) ? [...entry.recentBoardIds] : [],
    recentSceneIds: Array.isArray(entry.recentSceneIds) ? [...entry.recentSceneIds] : [],
    connectedAt: entry.connectedAt,
  };
}

/** @param {any} validated @param {any} existing @param {any} lease @param {string | null} cachedTitle @param {number} now */
function buildAgentEntry(validated, existing, lease, cachedTitle, now) {
  return {
    agentId: validated.agentId,
    agentType: lease.effectiveAgentType,
    name: lease.effectiveName,
    ...(lease.resolvedAuthName ? { authoritativeName: lease.resolvedAuthName } : {}),
    color: existing?.color ?? pickColor(validated.agentId),
    sessionId: validated.sessionId,
    ...(lease.activeSessions ? { activeSessions: lease.activeSessions } : {}),
    sessionTitle: validated.sessionTitle ?? existing?.sessionTitle ?? cachedTitle ?? null,
    lastBoardId: existing?.lastBoardId ?? null,
    lastSceneId: existing?.lastSceneId ?? null,
    recentBoardIds: Array.isArray(existing?.recentBoardIds) ? [...existing.recentBoardIds] : [],
    recentSceneIds: Array.isArray(existing?.recentSceneIds) ? [...existing.recentSceneIds] : [],
    connectedAt: existing?.connectedAt ?? new Date(now).toISOString(),
    expiresAt: lease.nextExpiresAt,
    leaseToken: existing?.leaseToken ?? lease.nextLeaseToken,
  };
}

function pickColor(/** @type {string} */ agentId) {
  let hash = 2166136261;
  for (const ch of agentId) {
    hash = Math.imul(hash ^ (ch.codePointAt(0) ?? 0), 16777619);
  }
  return AGENT_PALETTE[(hash >>> 0) % AGENT_PALETTE.length];
}

function validateAgentInput(/** @type {any} */ input, /** @type {any} */ expectedProjectId) {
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

function pushRecentId(/** @type {any} */ list, /** @type {string} */ value, max = 32) {
  if (!value) return Array.isArray(list) ? list : [];
  const prev = Array.isArray(list) ? list : [];
  if (prev[0] === value) return prev;
  return [value, ...prev.filter(item => item !== value)].slice(0, max);
}

function toPublicAgent(/** @type {any} */ entry) {
  const avatarUrl = resolveBotAvatarUrlForAgent(entry);
  return {
    agentId: entry.agentId,
    agentType: entry.agentType,
    name: entry.name,
    color: entry.color,
    ...(avatarUrl ? { avatarUrl } : {}),
    canWake: Boolean(entry.sessionId),
    sessionTitle: entry.sessionTitle ?? null,
    lastBoardId: entry.lastBoardId ?? null,
    lastSceneId: entry.lastSceneId ?? null,
    recentBoardIds: Array.isArray(entry.recentBoardIds) ? [...entry.recentBoardIds] : [],
    recentSceneIds: Array.isArray(entry.recentSceneIds) ? [...entry.recentSceneIds] : [],
    connectedAt: entry.connectedAt,
  };
}

/** @param {(snap: any) => void} [broadcast] @param {Record<string, any>} [opts] */
export function createAgentRegistry(broadcast = () => {}, {
  expectedProjectId = null,
  onRemove = null,
  onHeartbeat = null,
  resolveSessionTitle = null,
  resolveSessionTitles = null,
  hasActiveClients = null,
  sessionTitleTtlMs = 120_000,
  sessionTitleErrorTtlMs = 30_000,
  sessionTitleRefreshIntervalMs = 15_000,
  sessionTitleRefreshMinIntervalMs = 3_000,
} = {}) {
  /** @type {Map<string, any>} */ const agents = new Map();
  /** @type {Map<string, any>} */ const sessionTitleCache = new Map();
  /** @type {Promise<any> | null} */ let batchRefreshInFlight = null;
  let lastBatchRefreshAt = 0;

  function scheduleSessionTitleLookup(/** @type {string} */ agentId, /** @type {string} */ sessionId) {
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
      .then(v => v, () => null)
      .then((/** @type {any} */ resolvedTitle) => {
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
      if (entry?.activeSessions instanceof Map) {
        const res = pruneEntrySessions(entry, now);
        if (res.empty) {
          if (agents.delete(id)) {
            changed = true;
            onRemove?.(id);
          }
        } else if (res.changed) {
          changed = true;
        }
        continue;
      }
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
        /** @type {any} */ let titles = null;
        await disposeQuietly(async () => { titles = await resolveSessionTitles({ force }); });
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
          /** @type {any} */ let raw = null;
          await disposeQuietly(async () => { raw = await resolveSessionTitle({ sessionId: target.sessionId, agentId: target.agentId }); });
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
    /** @type {string | null} */ let victimId = null;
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

  /** @param {any} input @param {{ leaseToken?: string | null, requireLease?: boolean, allowCustomSession?: boolean, boundAgent?: any, authoritativeName?: string | null, authoritativeAgentType?: string | null }} [opts] */
  function register(input, { leaseToken = null, requireLease = false, allowCustomSession = false, boundAgent = null, authoritativeName = null, authoritativeAgentType = null } = {}) {
    const validated = validateAgentInput(input, expectedProjectId);
    const now = Date.now();
    const pruned = prune(now);
    const fail = (/** @type {number} */ status, /** @type {string} */ message) => {
      if (pruned) broadcast(snapshot());
      throw new AgentRegistryError(status, message);
    };

    const isBotPrincipal = isBotAgentId(validated.agentId);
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
        if (id === validated.agentId) continue;
        const holdsSession = entry.sessionId === validated.sessionId
          || (entry.activeSessions instanceof Map && entry.activeSessions.has(validated.sessionId));
        if (holdsSession) {
          fail(409, '该 Orca 会话已被其他 Agent 占用');
        }
      }
    } else if (validated.agentId.startsWith('orca-')) {
      fail(422, 'orca- 前缀的 Agent ID 必须提供对应的 Orca 会话 ID');
    }

    let evicted = false;
    const existing = agents.get(validated.agentId);
    if (!existing && agents.size >= MAX_AGENTS) {
      if (validated.sessionId && evictSessionless()) {
        evicted = true;
      } else {
        fail(429, '已连接 Agent 已达上限');
      }
    }
    const cachedTitle = validated.sessionId ? (sessionTitleCache.get(validated.sessionId)?.title ?? null) : null;
    const lease = prepareRegistrationLease({
      existing, validated, isBotPrincipal, customSessionAllowed, leaseToken, requireLease,
      authoritativeName, authoritativeAgentType, cachedTitle, now, fail,
    });
    const next = buildAgentEntry(validated, existing, lease, cachedTitle, now);
    agents.set(validated.agentId, next);
    onHeartbeat?.({ agentId: validated.agentId, sessionId: validated.sessionId });
    const changed = pruned || evicted || !existing || existing.name !== next.name
      || existing.agentType !== next.agentType || (existing.sessionTitle ?? null) !== (next.sessionTitle ?? null)
      || Boolean(existing.sessionId) !== Boolean(next.sessionId);
    if (changed) broadcast(snapshot());
    if (validated.sessionId && !validated.sessionTitle) scheduleSessionTitleLookup(validated.agentId, validated.sessionId);
    return { agent: toPublicAgent(next), leaseToken: lease.nextLeaseToken };
  }

  return {
    snapshot,
    prune,
    listRoutingCandidates() {
      const now = Date.now();
      return [...agents.values()].filter(entry => entry.expiresAt > now).map(entry => toRoutingCandidate(entry, now));
    },
    getActiveSessionIds(/** @type {string} */ agentId) {
      const now = Date.now();
      const entry = agents.get(agentId);
      if (!entry || entry.expiresAt <= now) return [];
      return getEntryActiveSessionIds(entry, now);
    },
    getRoutingCandidate(/** @type {string} */ agentId) {
      const now = Date.now();
      const entry = agents.get(agentId);
      if (!entry || entry.expiresAt <= now) return null;
      return entry;
    },
    getByLeaseToken(/** @type {string} */ leaseToken) {
      if (typeof leaseToken !== 'string' || !leaseToken) return null;
      const now = Date.now();
      for (const entry of agents.values()) {
        if (entry.expiresAt > now && entryMatchesLeaseToken(entry, leaseToken, now)) {
          return toPublicAgent(entry);
        }
      }
      return null;
    },
    register,
    upsert(/** @type {any} */ input, /** @type {any} */ options) {
      return register(input, options).agent;
    },
    /** @param {string} agentId @param {{ boardId?: string | null, sceneId?: string | null }} [opts] */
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
    /** @param {string} id @param {{ leaseToken?: string | null, requireLease?: boolean }} [opts] */
    remove(id, { leaseToken = null, requireLease = false } = {}) {
      if (!validAgentId(id)) throw new AgentRegistryError(422, 'Agent ID 无效');
      const now = Date.now();
      const pruned = prune(now);
      const existing = agents.get(id);
      if (!existing) {
        if (pruned) broadcast(snapshot());
        return false;
      }
      if ((requireLease || leaseToken !== null) && !entryMatchesLeaseToken(existing, leaseToken ?? '', now)) {
        if (pruned) broadcast(snapshot());
        throw new AgentRegistryError(403, 'Agent 租约令牌缺失或无效');
      }
      if (removeBotSessionLease(existing, leaseToken, now).partialRemoved) {
        broadcast(snapshot());
        return true;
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

function readBody(/** @type {any} */ request) {
  return readJsonBody(request, /** @type {any} */ ({
    maxBytes: MAX_BYTES,
    requireJsonContentType: true,
    tooLargeMessage: 'Agent 登记请求体超过 16 KiB',
    onError: (/** @type {number} */ status, /** @type {string} */ message) => new AgentRegistryError(status, message),
  }));
}

/** @param {any} registry @param {any} request @param {string} pathname @param {string} origin @param {{ allowCustomSession?: any, resolveBoundAgent?: any, verifyPageToken?: ((token: string) => boolean) | null, verifyControlToken?: ((token: string) => boolean) | null, verifyAgentToken?: ((token: string) => unknown) | null, requirePageToken?: boolean }} [opts] */
export async function handleAgents(registry, request, pathname, origin, {
  allowCustomSession = null,
  resolveBoundAgent = null,
  verifyPageToken = null,
  verifyControlToken = null,
  verifyAgentToken = null,
  requirePageToken = true,
} = {}) {
  const collection = pathname === '/api/agents';
  const allow = collection ? 'GET, POST' : 'DELETE';
  try {
    if (collection && request.method === 'GET') {
      return { status: 200, body: registry.snapshot() };
    }
    if (!allow.split(', ').includes(request.method)) {
      return { status: 405, body: { message: '请求方法不受支持' }, headers: { Allow: allow } };
    }
    const auth = authorizeLocalProtectedRequest(request, origin, {
      verifyControlToken,
      verifyAgentToken: verifyAgentToken ?? ((/** @type {string} */ tok) => registry?.getByLeaseToken?.(tok) ?? null),
      verifyPageToken,
      requirePageToken,
    });
    if (!auth.ok) return { status: auth.status, body: auth.body };
    const rawToken = request.headers['x-miyoo-agent-token'];
    const leaseToken = typeof rawToken === 'string' ? rawToken : null;
    if (collection) {
      const body = await readBody(request);
      const boundAgent = typeof body?.agentId === 'string' && typeof resolveBoundAgent === 'function'
        ? await resolveBoundAgent(body.agentId)
        : null;
      const authResult = body?.sessionId && typeof allowCustomSession === 'function'
        ? await allowCustomSession(body?.agentId, body?.sessionId)
        : false;
      const { allowed, authoritativeName, authoritativeAgentType } = parseCustomSessionAuth(authResult);
      const { agent, leaseToken: issuedToken } = registry.register(body, {
        leaseToken,
        requireLease: true,
        allowCustomSession: allowed,
        boundAgent,
        authoritativeName,
        authoritativeAgentType,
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
