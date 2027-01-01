// @ts-check
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createAgentLaunchHandlers } from './agent-launch-api.mjs';
import {
  ALL_SETTLED_ORCA_STATES,
  createAgentSessionsPresenceSync,
  logSessionError,
  parseOrcaSessionsMeta,
} from './agent-sessions-sync.mjs';
import { createOrcaTitleResolvers } from './agent-sessions-view.mjs';
import {
  bindGroupSession,
  emptyAgentSessionsDoc,
  getSessionGroupIds,
  mergeAgentsWithSessions,
  normalizeGroupKey,
  pruneOrphanGroupBindings,
  readAgentSessions,
  summarizeGroupSessions,
  unlinkAgentSession,
  upsertAgentSession,
} from './agent-sessions.mjs';
import { handleAgents } from './agents.mjs';
import { collectBotSessionContext, resolveAuthorizedBot } from './bot-session-leases.mjs';
import { authorizeLocalProtectedRequest } from '../security-public/local-trust-auth.mjs';
import { assertBrowserWriteAuthorized } from '../changes/changes.mjs';
import { collectBoundAgents, expectedOrcaAgentId } from './host-wakeup.mjs';
import { syncInferredOrcaPresence } from './orca-presence-observer.mjs';
import { normalizeOrcaSessionId } from './orca-workspace.mjs';

export { createOrcaTitleResolvers };

const MAX_BODY_BYTES = 16 * 1024;
const CANDIDATE_TTL_MS = 5 * 60 * 1000;
const ORCA_STATE_SYNC_INTERVAL_MS = 3_000;
const ORPHAN_RECONCILE_DELAY_MS = 3_000;

const readAgentSessionsDynamic = /** @type {(args: Record<string, any>) => Promise<any>} */ (readAgentSessions);
const bindGroupSessionDynamic = /** @type {(args: Record<string, any>) => Promise<any>} */ (bindGroupSession);
const upsertAgentSessionDynamic = /** @type {(args: Record<string, any>) => Promise<any>} */ (upsertAgentSession);
const unlinkAgentSessionDynamic = /** @type {(args: Record<string, any>) => Promise<any>} */ (unlinkAgentSession);
const pruneOrphansDynamic = /** @type {(args: Record<string, any>) => Promise<any>} */ (pruneOrphanGroupBindings);
const handleAgentsDynamic = /** @type {(reg: any, req: any, subpath: string, origin: string, opts?: Record<string, any>) => Promise<any>} */ (handleAgents);
const assertWriteAuthorizedDynamic = /** @type {(req: any, origin: string, opts?: Record<string, any>) => void} */ (assertBrowserWriteAuthorized);
const mergeAgentsDynamic = /** @type {(args: Record<string, any>) => any[]} */ (mergeAgentsWithSessions);
const syncInferredPresenceDynamic = /** @type {(args: Record<string, any>) => any} */ (syncInferredOrcaPresence);
const createLaunchHandlersDynamic = /** @type {(deps: Record<string, any>) => any} */ (createAgentLaunchHandlers);

class SessionApiError extends Error {
  /** @param {number} status @param {string} code @param {string} message */
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * 校验浏览器写操作 Origin 与页面令牌，或本机受控进程 ControlToken / AgentToken。
 * @param {any} request
 * @param {string} origin
 * @param {{ verifyPageToken?: any, verifyControlToken?: ((token: string) => boolean) | null, verifyAgentToken?: ((token: string) => unknown) | null }} [opts]
 */
function assertWriteOrigin(request, origin, { verifyPageToken, verifyControlToken = null, verifyAgentToken = null } = {}) {
  const headers = request?.headers ?? {};
  if (headers['x-miyoo-control-token'] !== undefined || headers['x-miyoo-agent-token'] !== undefined) {
    const auth = authorizeLocalProtectedRequest(request, origin, { verifyControlToken, verifyAgentToken, verifyPageToken, requirePageToken: true });
    if (!auth.ok) throw new SessionApiError(auth.status, auth.body.code, auth.body.message);
    return;
  }
  try {
    assertWriteAuthorizedDynamic(request, origin, { forbidAgentHeader: true, verifyPageToken, requirePageToken: true });
  } catch (/** @type {any} */ error) {
    if (Number.isInteger(error?.status) && typeof error?.code === 'string') {
      throw new SessionApiError(error.status, error.code, error.message);
    }
    throw error;
  }
}

/** @param {any} request */
async function readJsonBody(request) {
  const ct = request.headers['content-type'] ?? '';
  if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(ct)) {
    throw new SessionApiError(415, 'CONTENT_TYPE_UNSUPPORTED', '请求体必须是 application/json');
  }
  if (Number(request.headers['content-length']) > MAX_BODY_BYTES) {
    throw new SessionApiError(413, 'BODY_TOO_LARGE', '请求体超过 16 KiB');
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > MAX_BODY_BYTES) throw new SessionApiError(413, 'BODY_TOO_LARGE', '请求体超过 16 KiB');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new SessionApiError(422, 'INVALID_JSON', '请求体不是有效的 UTF-8 JSON');
  }
}

/** @param {Record<string, any>} opts */
async function resolveProfileBoundAgent({ profileDir, projectId, agentId, readOptionalJson }) {
  if (!profileDir || !agentId || typeof readOptionalJson !== 'function') return null;
  const profile = await readOptionalJson(path.join(profileDir, 'profile.json'));
  if (!profile) return null;
  const collected = collectBoundAgents({ profile, projectId });
  return collected.ok ? (collected.agents.get(agentId) ?? null) : null;
}

/**
 * 为单个项目维护合并后的 Agent 视图（MCP 实时在线 + agent-sessions.json 已登记），
 * 并管理按需获取的 Orca 候选会话缓存（仅用户点击「关联已有会话…」时拉取，不暴露原始 sessionId）。
 * @param {Record<string, any>} options
 */
export function createProjectAgentSessionsBridge({
  projectDir,
  descDir = null,
  profileDir,
  projectId,
  agentRegistry,
  hostAdapter,
  directManager = null,
  broadcastAgents,
  presenceHub = null,
  layoutGuard = null,
  notifyChangesUpdated = null,
  hasActiveClients = null,
  syncIntervalMs = ORCA_STATE_SYNC_INTERVAL_MS, orphanReconcileDelayMs = ORPHAN_RECONCILE_DELAY_MS,
  batchStartGraceMs, botHandoffConfirmCycles,
}) {
  const effectiveDescDir = descDir ?? (projectDir ? path.join(projectDir, 'canvas') : null);
  /** @type {any} */
  let cachedDoc = emptyAgentSessionsDoc(projectId);
  /** @type {Map<string, any>} */
  let orcaMetaBySession = new Map();
  /** @type {Promise<any> | null} */
  let orcaRefreshInflight = null;
  /** @type {Map<string, any>} */
  let candidateCache = new Map();
  let candidateFetchedAt = 0;
  let lastOrcaSyncAt = 0;

  async function readCanvasSnapshot() {
    if (!effectiveDescDir) return null;
    try {
      return JSON.parse(await readFile(path.join(effectiveDescDir, 'canvas.json'), 'utf8'));
    } catch {
      return null;
    }
  }

  async function reloadDoc() {
    if (!profileDir) {
      cachedDoc = emptyAgentSessionsDoc(projectId);
      return cachedDoc;
    }
    try {
      cachedDoc = await readAgentSessionsDynamic({ projectDir, profileDir, projectId });
    } catch {
      cachedDoc = emptyAgentSessionsDoc(projectId);
    }
    return cachedDoc;
  }

  const presenceSync = createAgentSessionsPresenceSync({
    effectiveDescDir, agentRegistry, hostAdapter, directManager, presenceHub, layoutGuard,
    hasActiveClients, syncIntervalMs, orphanReconcileDelayMs, batchStartGraceMs, botHandoffConfirmCycles,
    getCachedDoc: () => cachedDoc,
    getOrcaMeta: () => orcaMetaBySession,
    getLastOrcaSyncAt: () => lastOrcaSyncAt,
    refreshFromOrca,
    snapshot,
    broadcastAgents,
  });

  function snapshot() {
    const liveCandidates = agentRegistry.listRoutingCandidates();
    presenceSync.pruneLaunching(liveCandidates);
    return {
      agents: mergeAgentsDynamic({
        liveCandidates, sessionDoc: cachedDoc, orcaSessionMeta: orcaMetaBySession,
        launchingSessions: presenceSync.launchingSessions, includeSessionId: false,
      }),
      groupSessions: summarizeGroupSessions(cachedDoc),
    };
  }

  function listRoutingCandidates() {
    const liveCandidates = agentRegistry.listRoutingCandidates();
    presenceSync.pruneLaunching(liveCandidates);
    return mergeAgentsDynamic({
      liveCandidates, sessionDoc: cachedDoc, orcaSessionMeta: orcaMetaBySession,
      launchingSessions: presenceSync.launchingSessions, includeSessionId: true,
    });
  }

  async function refreshFromOrca({ force = false, now = Date.now() } = {}) {
    if (!force && orcaRefreshInflight) return orcaRefreshInflight;
    const run = (async () => {
      await reloadDoc();
      lastOrcaSyncAt = Date.now();
      let changed = false;
      let settledPresence = 0;
      const botContext = await collectBotSessionContext({ agentRegistry, cachedDoc, observedEntries: presenceSync.getObservedSessionsEntries?.() ?? [], projectDir, descDir: effectiveDescDir, profileDir, onError: logSessionError });
      if (typeof hostAdapter?.listSessions === 'function') {
        const res = await hostAdapter.listSessions({ force }).catch((/** @type {unknown} */ error) => {
          logSessionError('refreshFromOrca-listSessions', error);
          return { ok: false, agents: [] };
        });
        if (res?.ok && Array.isArray(res.agents)) {
          const prevMeta = orcaMetaBySession;
          const nextMeta = parseOrcaSessionsMeta(res.agents);
          changed = JSON.stringify([...prevMeta.entries()]) !== JSON.stringify([...nextMeta.entries()]);
          orcaMetaBySession = nextMeta;
          settledPresence = presenceSync.settleFinishedOrcaPresence(prevMeta, nextMeta, { botSessionIdsByAgentId: botContext.botSessionIdsByAgentId, now });
        }
      }
      let inferredCount = 0;
      if (projectDir && presenceHub && typeof hostAdapter?.listProjectSessions === 'function') {
        const projRes = await hostAdapter.listProjectSessions({ projectDir, includeSubdirs: true, includeTerminals: false, force })
          .catch((/** @type {unknown} */ error) => {
            logSessionError('refreshFromOrca-listProjectSessions', error);
            return { ok: false, sessions: [] };
          });
        if (projRes?.ok && Array.isArray(projRes.sessions) && projRes.sessions.some((/** @type {any} */ s) => s?.state === 'working')) {
          const canvasDoc = await readCanvasSnapshot();
          if (canvasDoc) {
            const syncRes = syncInferredPresenceDynamic({
              projectSessions: projRes.sessions, presenceHub, agentRegistry, sessionDoc: cachedDoc, directManager,
              canvas: canvasDoc, botSessionIds: botContext.botSessionIds, botAgentBySessionId: botContext.botAgentBySessionId,
            });
            inferredCount = syncRes.updated;
            for (const [aid, sid] of syncRes.agentSessionMap.entries()) {
              presenceSync.observedSessionByAgentId.set(aid, sid);
            }
          }
        }
      }
      let clearedLaunching = false;
      for (const sid of [...presenceSync.launchingSessions.keys()]) {
        const state = orcaMetaBySession.get(sid)?.state;
        if (ALL_SETTLED_ORCA_STATES.has(state) && !directManager?.hasActiveForSession?.(sid)) {
          if (presenceSync.clearLaunching(sid)) clearedLaunching = true;
        }
      }
      const titleRes = await agentRegistry.refreshSessionTitles({ force }).catch((/** @type {unknown} */ error) => {
        logSessionError('refreshFromOrca-refreshSessionTitles', error);
        return { ok: false, changed: false };
      });
      if (changed || titleRes?.changed) broadcastAgents?.(snapshot());
      return { ok: true, changed: Boolean(changed || titleRes?.changed || clearedLaunching || settledPresence > 0 || inferredCount > 0) };
    })();
    if (!force) {
      /** @type {Promise<any> | null} */
      let tracked = null;
      tracked = run.finally(() => {
        if (orcaRefreshInflight === tracked) orcaRefreshInflight = null;
      });
      orcaRefreshInflight = tracked;
      return tracked;
    }
    return run;
  }

  async function fetchOrcaCandidates({ force = true } = {}) {
    if (typeof hostAdapter?.listProjectSessions !== 'function') {
      return { ok: false, message: '当前宿主适配器不支持查询已有 Orca 会话', candidates: [] };
    }
    const [res, doc] = await Promise.all([
      hostAdapter.listProjectSessions({ projectDir, includeSubdirs: true, includeTerminals: false, force }),
      reloadDoc(),
    ]);
    if (!res?.ok) return { ok: false, message: '无法读取本机 Orca 会话列表', candidates: [] };
    const liveBySid = new Set(agentRegistry.listRoutingCandidates().map((/** @type {any} */ item) => normalizeOrcaSessionId(item.sessionId)).filter(Boolean));
    const nextCache = new Map();
    const candidates = [];
    for (const item of res.sessions ?? []) {
      const agentId = doc.sessions?.[item.sessionId]?.agentId ?? expectedOrcaAgentId(item.sessionId);
      nextCache.set(agentId, { ...item, agentId });
      if (doc.sessions?.[item.sessionId] || liveBySid.has(item.sessionId)) continue;
      candidates.push({
        agentId, title: item.title, provider: item.provider, state: item.state,
        relativePath: item.relativePath, connectionMode: 'orca-direct', alreadyLinked: false,
        groupIds: getSessionGroupIds(doc, item.sessionId),
      });
    }
    candidateCache = nextCache;
    candidateFetchedAt = Date.now();
    return { ok: true, candidates };
  }

  /** @param {string} agentId */
  async function resolveCandidate(agentId) {
    if (candidateCache.has(agentId) && (Date.now() - candidateFetchedAt) < CANDIDATE_TTL_MS) {
      return candidateCache.get(agentId);
    }
    await fetchOrcaCandidates({ force: true });
    return candidateCache.get(agentId) ?? null;
  }

  /** @param {any} canvas */
  async function pruneOrphans(canvas) {
    if (!profileDir || !canvas) return;
    const res = await pruneOrphansDynamic({ projectDir, profileDir, projectId, canvas })
      .catch((/** @type {unknown} */ error) => {
        logSessionError('pruneOrphans', error);
        return null;
      });
    if (res?.doc) {
      cachedDoc = res.doc;
      if (res.pruned?.length) broadcastAgents?.(snapshot());
    }
  }

  /** @param {any} request @param {string} origin @param {{ verifyPageToken?: any }} opts */
  async function handleLinkSession(request, origin, { verifyPageToken }) {
    if (request.method !== 'POST') return { status: 405, headers: { Allow: 'POST' }, body: { message: '请求方法不受支持' } };
    assertWriteOrigin(request, origin, { verifyPageToken });
    if (!profileDir) throw new SessionApiError(422, 'PROFILE_DIR_MISSING', '缺少本机配置目录，无法保存会话登记');
    const body = await readJsonBody(request);
    const agentIds = Array.isArray(body?.agentIds)
      ? body.agentIds.filter((/** @type {any} */ id) => typeof id === 'string' && id.trim())
      : (typeof body?.agentId === 'string' && body.agentId.trim() ? [body.agentId.trim()] : []);
    if (!agentIds.length) throw new SessionApiError(422, 'INVALID_AGENT_ID', '请选择要关联的 Orca 会话');
    const hasGroup = Object.hasOwn(body ?? {}, 'groupId');
    const groupId = hasGroup ? body.groupId : undefined;
    if (hasGroup && groupId !== null && !normalizeGroupKey(groupId)) throw new SessionApiError(422, 'INVALID_GROUP_ID', '场景分组 ID 无效');
    for (const id of agentIds) {
      const candidate = await resolveCandidate(id);
      if (!candidate) throw new SessionApiError(404, 'CANDIDATE_NOT_FOUND', `未找到属于当前项目的 Orca 会话：${id}`);
      cachedDoc = await upsertAgentSessionDynamic({
        projectDir, profileDir, projectId,
        session: { sessionId: candidate.sessionId, agentId: candidate.agentId, origin: 'linked', provider: candidate.provider, label: candidate.title },
        bindGroupId: groupId,
      });
      const candidateSid = normalizeOrcaSessionId(candidate.sessionId);
      if (candidateSid) {
        orcaMetaBySession.set(candidateSid, {
          title: candidate.title ?? null, provider: candidate.provider ?? null,
          state: typeof candidate.state === 'string' ? candidate.state.trim().toLowerCase() : null,
        });
      }
    }
    const nextSnap = snapshot();
    broadcastAgents?.(nextSnap);
    return { status: 200, body: { ok: true, ...nextSnap } };
  }

  /** @param {any} request @param {string} origin @param {{ verifyPageToken?: any }} opts */
  async function handleBindSession(request, origin, { verifyPageToken }) {
    if (request.method !== 'POST') return { status: 405, headers: { Allow: 'POST' }, body: { message: '请求方法不受支持' } };
    assertWriteOrigin(request, origin, { verifyPageToken });
    if (!profileDir) throw new SessionApiError(422, 'PROFILE_DIR_MISSING', '缺少本机配置目录，无法保存场景绑定');
    const body = await readJsonBody(request);
    const groupId = body?.groupId ?? null;
    if (groupId !== null && !normalizeGroupKey(groupId)) throw new SessionApiError(422, 'INVALID_GROUP_ID', '场景分组 ID 无效');
    const targetAgentId = typeof body?.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : null;
    let sessionId = null;
    let sessionMeta = null;
    if (targetAgentId) {
      const live = agentRegistry.getRoutingCandidate(targetAgentId);
      if (live?.sessionId) {
        sessionId = live.sessionId;
        sessionMeta = { agentId: live.agentId, origin: 'mcp', provider: live.agentType, label: live.sessionTitle || live.name };
      }
    }
    const mode = ['replace', 'add', 'switch'].includes(body?.mode) ? body.mode : 'replace';
    try {
      cachedDoc = await bindGroupSessionDynamic({ projectDir, profileDir, projectId, groupId, sessionId, agentId: targetAgentId, sessionMeta, mode });
    } catch (/** @type {any} */ error) {
      throw new SessionApiError(422, 'BIND_FAILED', error.message || '绑定场景会话失败');
    }
    const nextSnap = snapshot();
    broadcastAgents?.(nextSnap);
    return { status: 200, body: { ok: true, ...nextSnap } };
  }

  /** @param {any} request @param {string} origin @param {{ verifyPageToken?: any }} opts */
  async function handleUnlinkSession(request, origin, { verifyPageToken }) {
    if (request.method !== 'POST') return { status: 405, headers: { Allow: 'POST' }, body: { message: '请求方法不受支持' } };
    assertWriteOrigin(request, origin, { verifyPageToken });
    if (!profileDir) throw new SessionApiError(422, 'PROFILE_DIR_MISSING', '缺少本机配置目录');
    const body = await readJsonBody(request);
    const targetAgentId = typeof body?.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : null;
    if (!targetAgentId) throw new SessionApiError(422, 'INVALID_AGENT_ID', '请指定要断开的会话');
    const res = await unlinkAgentSessionDynamic({ projectDir, profileDir, projectId, agentId: targetAgentId });
    if (res.doc) cachedDoc = res.doc;
    const nextSnap = snapshot();
    broadcastAgents?.(nextSnap);
    return { status: 200, body: { ok: true, removed: res.removed, ...nextSnap } };
  }

  const launchHandlers = createLaunchHandlersDynamic({
    projectDir, profileDir, projectId, hostAdapter, directManager, presenceHub, notifyChangesUpdated,
    refreshFromOrca, reloadDoc, snapshot, listRoutingCandidates, broadcastAgents,
    markLaunching: presenceSync.markLaunching, clearLaunching: presenceSync.clearLaunching,
    assertWriteOrigin, readJsonBody, SessionApiError,
  });

  return {
    getSessionDoc: () => cachedDoc,
    reloadDoc,
    snapshot,
    listRoutingCandidates,
    refreshFromOrca,
    pruneOrphans,
    markLaunching: presenceSync.markLaunching,
    clearLaunching: presenceSync.clearLaunching,
    noteClientActivity: presenceSync.noteClientActivity,
    handleAgentHeartbeat: presenceSync.handleAgentHeartbeat,
    handleAgentRemoved: presenceSync.handleAgentRemoved,
    reconcileOrphanBuilding: presenceSync.reconcileOrphanBuilding,
    close: presenceSync.close,
    /** @param {any} request @param {string} subpath @param {string} origin @param {{ verifyPageToken?: any, verifyControlToken?: ((token: string) => boolean) | null, verifyAgentToken?: ((token: string) => unknown) | null }} [opts] */
    async handleSessionRoute(request, subpath, origin, { verifyPageToken, verifyControlToken = null, verifyAgentToken = null } = {}) {
      try {
        if (subpath === '/api/agents/orca-catalog') return await launchHandlers.handleCatalog(request);
        if (subpath === '/api/agents/orca-models') return await launchHandlers.handleModels(request);
        if (subpath === '/api/agents/sessions/launch' || subpath === '/api/agents/launch') return await launchHandlers.handleLaunch(request, origin, { verifyPageToken, verifyControlToken, verifyAgentToken });
        if (subpath === '/api/agents/orca-candidates') {
          if (request.method !== 'GET') return { status: 405, headers: { Allow: 'GET' }, body: { message: '请求方法不受支持' } };
          const result = await fetchOrcaCandidates({ force: true });
          return { status: result.ok ? 200 : 502, body: result };
        }
        if (subpath === '/api/agents/sessions/link') return await handleLinkSession(request, origin, { verifyPageToken });
        if (subpath === '/api/agents/sessions/bind') return await handleBindSession(request, origin, { verifyPageToken });
        if (subpath === '/api/agents/sessions/unlink') return await handleUnlinkSession(request, origin, { verifyPageToken });
        return null;
      } catch (error) {
        if (error instanceof SessionApiError) return { status: error.status, body: { code: error.code, message: error.message } };
        throw error;
      }
    },
    /** @param {any} request @param {string} subpath @param {string} origin @param {{ verifyPageToken?: any, verifyControlToken?: ((token: string) => boolean) | null, verifyAgentToken?: ((token: string) => unknown) | null, readOptionalJson?: any }} [opts] */
    async handleAgentsRoute(request, subpath, origin, { verifyPageToken, verifyControlToken = null, verifyAgentToken = null, readOptionalJson } = {}) {
      if (subpath === '/api/agents/refresh') {
        if (request.method !== 'POST') return { status: 405, headers: { Allow: 'POST' }, body: { message: '请求方法不受支持' } };
        if (request.headers.origin !== undefined && request.headers.origin !== origin) return { status: 403, body: { message: 'Origin 不匹配' } };
        const result = await refreshFromOrca({ force: false });
        return { status: 200, body: { ok: true, ...result, ...snapshot() } };
      }
      const sessionRes = await this.handleSessionRoute(request, subpath, origin, { verifyPageToken, verifyControlToken, verifyAgentToken });
      if (sessionRes) return sessionRes;
      if (subpath === '/api/agents' && request.method === 'GET') {
        await reloadDoc();
        presenceSync.noteClientActivity();
        const persistedIds = Object.keys(cachedDoc?.sessions ?? {});
        if (persistedIds.some(sid => !orcaMetaBySession.has(sid)) && typeof hostAdapter?.listSessions === 'function') {
          void refreshFromOrca({ force: false })
            .catch((/** @type {unknown} */ error) => logSessionError('handleAgentsRoute-refresh', error));
        }
        return { status: 200, body: snapshot() };
      }
      /** @param {string} agentId */
      const resolveBoundAgent = agentId => resolveProfileBoundAgent({ profileDir, projectId, agentId, readOptionalJson });
      const res = await handleAgentsDynamic(agentRegistry, request, subpath, origin, {
        resolveBoundAgent, verifyPageToken, verifyControlToken, verifyAgentToken, requirePageToken: true,
        allowCustomSession: (/** @type {string} */ agentId) => resolveAuthorizedBot({ agentId, hostAdapter, cachedDoc, projectDir, profileDir, onError: logSessionError }),
      });
      if (res.status === 200 && subpath === '/api/agents' && request.method === 'POST') broadcastAgents?.(snapshot());
      return res;
    },
  };
}
