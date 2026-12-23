import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  AGENT_SESSIONS_FILENAME,
  bindGroupSession,
  emptyAgentSessionsDoc,
  findSessionByAgentId,
  getSessionGroupIds,
  mergeAgentsWithSessions,
  normalizeGroupKey,
  pruneOrphanGroupBindings,
  readAgentSessions,
  summarizeGroupSessions,
  unlinkAgentSession,
  upsertAgentSession,
} from './agent-sessions.mjs';
import { collectBoundAgents, expectedOrcaAgentId, extractOrcaSessionTitle } from './host-wakeup.mjs';
import { createAgentLaunchHandlers } from './agent-launch-api.mjs';
import { handleAgents } from './agents.mjs';
import { assertBrowserWriteAuthorized } from './changes.mjs';
import { normalizeOrcaSessionId } from './orca-workspace.mjs';
import { reconcileOrphanBuildingBoards, syncInferredOrcaPresence } from './orca-presence-observer.mjs';
import { DONE_LINGER_TTL_MS } from './presence.mjs';

const MAX_BODY_BYTES = 16 * 1024;
const CANDIDATE_TTL_MS = 5 * 60 * 1000;
const ORCA_STATE_SYNC_INTERVAL_MS = 3_000;
const ORCA_CLIENT_ACTIVE_WINDOW_MS = 15_000;
const ORPHAN_RECONCILE_DELAY_MS = 3_000;
const GRACEFUL_SETTLED_ORCA_STATES = new Set(['done', 'completed', 'idle']);
const IMMEDIATE_SETTLED_ORCA_STATES = new Set(['error', 'stopped']);
const ALL_SETTLED_ORCA_STATES = new Set([...GRACEFUL_SETTLED_ORCA_STATES, ...IMMEDIATE_SETTLED_ORCA_STATES]);

class SessionApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function assertWriteOrigin(request, origin, { verifyPageToken } = {}) {
  try {
    assertBrowserWriteAuthorized(request, origin, {
      forbidAgentHeader: true,
      verifyPageToken,
      requirePageToken: true,
    });
  } catch (error) {
    if (Number.isInteger(error?.status) && typeof error?.code === 'string') {
      throw new SessionApiError(error.status, error.code, error.message);
    }
    throw error;
  }
}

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

export function createOrcaTitleResolvers(hostAdapter) {
  const resolveSessionTitle = async ({ sessionId }) => {
    if (!sessionId || typeof hostAdapter?.inspectSession !== 'function') return null;
    if (hostAdapter.name && hostAdapter.name !== 'orca') return null;
    const inspected = await hostAdapter.inspectSession({ sessionId });
    if (!inspected || inspected.ok === false) return null;
    return inspected.title ?? extractOrcaSessionTitle(inspected.data, sessionId);
  };
  const resolveSessionTitles = typeof hostAdapter?.listSessionTitles === 'function'
    ? async ({ force = false } = {}) => (hostAdapter.name && hostAdapter.name !== 'orca' ? null : ((await hostAdapter.listSessionTitles({ force }))?.titles ?? null))
    : null;
  return { resolveSessionTitle, resolveSessionTitles };
}

export async function readAgentSessionsEtag(profileDir) {
  if (!profileDir) return null;
  const file = path.join(profileDir, AGENT_SESSIONS_FILENAME);
  try {
    if ((await lstat(file)).isFile()) {
      return createHash('sha256').update(await readFile(file)).digest('hex');
    }
  } catch { /* 文件尚未创建或短暂不可读 */ }
  return null;
}

/**
 * 为单个项目维护合并后的 Agent 视图（MCP 实时在线 + agent-sessions.json 已登记），
 * 并管理按需获取的 Orca 候选会话缓存（仅用户点击「关联已有会话…」时拉取，不暴露原始 sessionId）。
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
  syncIntervalMs = ORCA_STATE_SYNC_INTERVAL_MS,
  orphanReconcileDelayMs = ORPHAN_RECONCILE_DELAY_MS,
}) {
  const effectiveDescDir = descDir ?? (projectDir ? path.join(projectDir, 'canvas') : null);
  let cachedDoc = emptyAgentSessionsDoc(projectId);
  let orcaMetaBySession = new Map();
  let orcaRefreshInflight = null;
  let candidateCache = new Map();
  let candidateFetchedAt = 0;
  let lastOrcaSyncAt = 0;
  let lastClientActivityAt = 0;
  let syncTimer = null;
  let orphanReconcileTimer = null;
  let closed = false;
  const launchingSessions = new Map();
  const launchingTimers = new Map();
  const observedSessionByAgentId = new Map();

  async function readCanvasSnapshot() {
    if (!effectiveDescDir) return null;
    try {
      return JSON.parse(await readFile(path.join(effectiveDescDir, 'canvas.json'), 'utf8'));
    } catch {
      return null;
    }
  }

  async function reconcileOrphanBuilding() {
    if (!effectiveDescDir) return { cleanedBoardIds: [] };
    return reconcileOrphanBuildingBoards({ descDir: effectiveDescDir, presenceHub, layoutGuard }).catch(() => ({ cleanedBoardIds: [] }));
  }

  function scheduleOrphanReconcile() {
    if (closed || !effectiveDescDir) return;
    if (orphanReconcileDelayMs <= 0) {
      void reconcileOrphanBuilding();
      return;
    }
    if (orphanReconcileTimer) clearTimeout(orphanReconcileTimer);
    orphanReconcileTimer = setTimeout(() => {
      orphanReconcileTimer = null;
      if (!closed) void reconcileOrphanBuilding();
    }, orphanReconcileDelayMs);
    orphanReconcileTimer.unref?.();
  }

  function isClientActive(now = Date.now()) {
    if (typeof hasActiveClients === 'function') return Boolean(hasActiveClients());
    return lastClientActivityAt > 0 && (now - lastClientActivityAt) < ORCA_CLIENT_ACTIVE_WINDOW_MS;
  }

  function stopSyncTimer() {
    if (syncTimer) {
      clearTimeout(syncTimer);
      syncTimer = null;
    }
  }

  function scheduleSyncTick() {
    if (closed || syncTimer || typeof hostAdapter?.listSessions !== 'function') return;
    if (!isClientActive()) {
      stopSyncTimer();
      return;
    }
    syncTimer = setTimeout(() => {
      syncTimer = null;
      if (closed || !isClientActive()) {
        stopSyncTimer();
        return;
      }
      void refreshFromOrca({ force: false }).catch(() => {}).finally(() => {
        if (!closed && isClientActive()) scheduleSyncTick();
      });
    }, syncIntervalMs);
    syncTimer.unref?.();
  }

  function noteClientActivity() {
    lastClientActivityAt = Date.now();
    if (typeof hostAdapter?.listSessions !== 'function') return;
    if (!isClientActive(lastClientActivityAt)) {
      stopSyncTimer();
      return;
    }
    if (lastClientActivityAt - lastOrcaSyncAt >= syncIntervalMs) {
      void refreshFromOrca({ force: false }).catch(() => {});
    }
    scheduleSyncTick();
  }

  function settleFinishedOrcaPresence(prevMeta, nextMeta) {
    if (!presenceHub || typeof presenceHub.snapshot !== 'function' || typeof presenceHub.upsert !== 'function') {
      return 0;
    }
    const livePresence = presenceHub.snapshot()?.agents ?? [];
    if (!livePresence.length) return 0;
    const liveCandidates = agentRegistry.listRoutingCandidates();
    const sidByAgentId = new Map(observedSessionByAgentId);
    for (const candidate of liveCandidates) {
      const sid = normalizeOrcaSessionId(candidate?.sessionId);
      if (sid && candidate?.agentId) {
        sidByAgentId.set(candidate.agentId, sid);
        observedSessionByAgentId.set(candidate.agentId, sid);
      }
    }
    for (const persisted of Object.values(cachedDoc?.sessions ?? {})) {
      const sid = normalizeOrcaSessionId(persisted?.sessionId);
      if (sid && persisted?.agentId) sidByAgentId.set(persisted.agentId, sid);
    }
    for (const sid of new Set([...prevMeta.keys(), ...nextMeta.keys()])) {
      const fallbackId = expectedOrcaAgentId(sid);
      if (fallbackId && !sidByAgentId.has(fallbackId)) sidByAgentId.set(fallbackId, sid);
    }

    let settled = 0;
    let needsOrphanReconcile = false;

    for (const live of livePresence) {
      if (!live?.agentId) continue;
      if (live.action === 'done' || live.action === 'idle') continue;
      const liveTargets = Array.isArray(live.targets) ? live.targets : [];
      const hasActiveChangeTarget = liveTargets.some(
        t => t && t.itemId && t.action !== 'done' && t.action !== 'idle',
      );
      if (live.batchId || live.itemId || hasActiveChangeTarget) continue;

      const sid = sidByAgentId.get(live.agentId);
      if (!sid) continue;
      if (directManager?.hasActiveForSession?.(sid)) continue;

      const nextInfo = nextMeta.get(sid);
      const nextState = nextInfo?.state ?? null;

      if (!nextInfo || IMMEDIATE_SETTLED_ORCA_STATES.has(nextState)) {
        if (presenceHub.removeIfPresent?.(live.agentId)) {
          settled += 1;
          needsOrphanReconcile = true;
        }
        if (!nextInfo) observedSessionByAgentId.delete(live.agentId);
        continue;
      }

      if (nextState === 'working') {
        presenceHub.touchAgent?.(live.agentId, { ttlMs: 15_000 });
        continue;
      }

      if (!GRACEFUL_SETTLED_ORCA_STATES.has(nextState)) continue;

      const cleanedTargets = liveTargets.length > 0
        ? liveTargets
            .filter(t => t && t.action !== 'idle')
            .map(({ expiresAt: _expiresAt, buildingLease: _bl, leaseStartedAt: _ls, ...rest }) => ({
              ...rest,
              action: 'done',
              ttlMs: DONE_LINGER_TTL_MS,
            }))
        : undefined;
      try {
        presenceHub.upsert({
          agentId: live.agentId,
          name: live.name,
          ...(live.color ? { color: live.color } : {}),
          ...(live.agentType ? { agentType: live.agentType } : {}),
          ...(live.sessionTitle ? { sessionTitle: live.sessionTitle } : {}),
          ...(live.boardId ? { boardId: live.boardId } : {}),
          ...(live.sceneId ? { sceneId: live.sceneId } : {}),
          ...(live.selector ? { selector: live.selector } : {}),
          ...(live.anchor ? { anchor: live.anchor } : {}),
          ...(live.x !== undefined ? { x: live.x } : {}),
          ...(live.y !== undefined ? { y: live.y } : {}),
          ...(live.route ? { route: live.route } : {}),
          ...(cleanedTargets && cleanedTargets.length > 0 ? { targets: cleanedTargets } : {}),
          action: 'done',
          ttlMs: DONE_LINGER_TTL_MS,
        });
        settled += 1;
        needsOrphanReconcile = true;
      } catch {}
    }
    if (needsOrphanReconcile) scheduleOrphanReconcile();
    return settled;
  }

  function handleAgentHeartbeat(agentId, sessionId = null) {
    if (!presenceHub || !agentId) return false;
    const sid = normalizeOrcaSessionId(sessionId) ?? observedSessionByAgentId.get(agentId) ?? null;
    if (sid) {
      observedSessionByAgentId.set(agentId, sid);
      const state = orcaMetaBySession.get(sid)?.state ?? null;
      if (state && ALL_SETTLED_ORCA_STATES.has(state)) return false;
    }
    return Boolean(presenceHub.touchBuildingLeases?.(agentId));
  }

  function handleAgentRemoved(agentId) {
    if (!agentId) return false;
    const sid = observedSessionByAgentId.get(agentId) ?? findSessionByAgentId(cachedDoc, agentId)?.sessionId ?? null;
    if (sid && orcaMetaBySession.get(sid)?.state === 'working') {
      return false;
    }
    const removed = Boolean(presenceHub?.removeIfPresent?.(agentId));
    scheduleOrphanReconcile();
    return removed;
  }

  function clearLaunchingTimer(sid) {
    const timer = launchingTimers.get(sid);
    if (timer) {
      clearTimeout(timer);
      launchingTimers.delete(sid);
    }
  }

  function pruneLaunching(liveCandidates = []) {
    const now = Date.now();
    const liveSids = new Set(
      liveCandidates.map(item => normalizeOrcaSessionId(item?.sessionId)).filter(Boolean),
    );
    let removed = false;
    for (const [sid, info] of launchingSessions.entries()) {
      if (!info || info.expiresAt <= now || liveSids.has(sid)) {
        launchingSessions.delete(sid);
        clearLaunchingTimer(sid);
        removed = true;
      }
    }
    return removed;
  }

  function markLaunching(sessionId, meta = {}) {
    const sid = normalizeOrcaSessionId(sessionId);
    if (!sid) return;
    const now = Date.now();
    const expiresAt = Number.isFinite(meta.expiresAt) ? meta.expiresAt : (now + 45_000);
    launchingSessions.set(sid, {
      startedAt: now,
      ...meta,
      expiresAt,
    });
    clearLaunchingTimer(sid);
    const delayMs = Math.max(1, expiresAt - now + 10);
    const timer = setTimeout(() => {
      launchingTimers.delete(sid);
      const removed = pruneLaunching(agentRegistry.listRoutingCandidates());
      if (removed) {
        broadcastAgents?.(snapshot());
      }
    }, delayMs);
    timer.unref?.();
    launchingTimers.set(sid, timer);
  }

  function clearLaunching(sessionId) {
    const sid = normalizeOrcaSessionId(sessionId);
    if (!sid) return false;
    const existed = launchingSessions.delete(sid);
    clearLaunchingTimer(sid);
    if (existed) {
      broadcastAgents?.(snapshot());
    }
    return existed;
  }

  function close() {
    closed = true;
    stopSyncTimer();
    if (orphanReconcileTimer) {
      clearTimeout(orphanReconcileTimer);
      orphanReconcileTimer = null;
    }
    for (const timer of launchingTimers.values()) {
      clearTimeout(timer);
    }
    launchingTimers.clear();
    launchingSessions.clear();
    observedSessionByAgentId.clear();
  }

  async function reloadDoc() {
    if (!profileDir) {
      cachedDoc = emptyAgentSessionsDoc(projectId);
      return cachedDoc;
    }
    try {
      cachedDoc = await readAgentSessions({ projectDir, profileDir, projectId });
    } catch {
      cachedDoc = emptyAgentSessionsDoc(projectId);
    }
    return cachedDoc;
  }

  function snapshot() {
    const liveCandidates = agentRegistry.listRoutingCandidates();
    pruneLaunching(liveCandidates);
    return {
      agents: mergeAgentsWithSessions({
        liveCandidates,
        sessionDoc: cachedDoc,
        orcaSessionMeta: orcaMetaBySession,
        launchingSessions,
        includeSessionId: false,
      }),
      groupSessions: summarizeGroupSessions(cachedDoc),
    };
  }

  function listRoutingCandidates() {
    const liveCandidates = agentRegistry.listRoutingCandidates();
    pruneLaunching(liveCandidates);
    return mergeAgentsWithSessions({
      liveCandidates,
      sessionDoc: cachedDoc,
      orcaSessionMeta: orcaMetaBySession,
      launchingSessions,
      includeSessionId: true,
    });
  }

  async function refreshFromOrca({ force = false } = {}) {
    if (!force && orcaRefreshInflight) {
      return orcaRefreshInflight;
    }
    const run = (async () => {
      await reloadDoc();
      lastOrcaSyncAt = Date.now();
      let changed = false;
      let settledPresence = 0;
      if (typeof hostAdapter?.listSessions === 'function') {
        const res = await hostAdapter.listSessions({ force }).catch(() => ({ ok: false, agents: [] }));
        if (res?.ok && Array.isArray(res.agents)) {
          const prevMeta = orcaMetaBySession;
          const nextMeta = new Map();
          for (const item of res.agents) {
            const sid = normalizeOrcaSessionId(
              item?.orcaSessionId ?? item?.chatSessionId ?? item?.sessionId ?? item?.id,
            );
            if (!sid) continue;
            nextMeta.set(sid, {
              title: extractOrcaSessionTitle(item, sid) ?? null,
              provider: typeof item.agent === 'string'
                ? item.agent
                : (typeof item.provider === 'string' ? item.provider : null),
              state: typeof item.state === 'string' ? item.state.trim().toLowerCase() : null,
            });
          }
          const prevSerialized = JSON.stringify([...prevMeta.entries()]);
          const nextSerialized = JSON.stringify([...nextMeta.entries()]);
          orcaMetaBySession = nextMeta;
          if (prevSerialized !== nextSerialized) changed = true;
          settledPresence = settleFinishedOrcaPresence(prevMeta, nextMeta);
        }
      }
      let inferredCount = 0;
      if (projectDir && presenceHub && typeof hostAdapter?.listProjectSessions === 'function') {
        const projRes = await hostAdapter.listProjectSessions({
          projectDir,
          includeSubdirs: true,
          includeTerminals: false,
          force,
        }).catch(() => ({ ok: false, sessions: [] }));
        if (projRes?.ok && Array.isArray(projRes.sessions) && projRes.sessions.some(s => s?.state === 'working')) {
          const canvasDoc = await readCanvasSnapshot();
          if (canvasDoc) {
            const syncRes = syncInferredOrcaPresence({
              projectSessions: projRes.sessions,
              presenceHub,
              agentRegistry,
              sessionDoc: cachedDoc,
              directManager,
              canvas: canvasDoc,
            });
            inferredCount = syncRes.updated;
            for (const [aid, sid] of syncRes.agentSessionMap.entries()) {
              observedSessionByAgentId.set(aid, sid);
            }
          }
        }
      }
      let clearedLaunching = false;
      for (const sid of [...launchingSessions.keys()]) {
        const state = orcaMetaBySession.get(sid)?.state;
        if (ALL_SETTLED_ORCA_STATES.has(state) && !directManager?.hasActiveForSession?.(sid)) {
          if (clearLaunching(sid)) {
            clearedLaunching = true;
          }
        }
      }
      const titleRes = await agentRegistry.refreshSessionTitles({ force }).catch(() => ({ ok: false, changed: false }));
      if (changed || titleRes?.changed) {
        broadcastAgents?.(snapshot());
      }
      return { ok: true, changed: Boolean(changed || titleRes?.changed || clearedLaunching || settledPresence > 0 || inferredCount > 0) };
    })();
    if (!force) {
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
    if (!res?.ok) {
      return { ok: false, message: '无法读取本机 Orca 会话列表', candidates: [] };
    }
    const liveBySid = new Set(
      agentRegistry.listRoutingCandidates()
        .map(item => normalizeOrcaSessionId(item.sessionId))
        .filter(Boolean),
    );
    const nextCache = new Map();
    const candidates = [];
    for (const item of res.sessions ?? []) {
      const agentId = doc.sessions?.[item.sessionId]?.agentId ?? expectedOrcaAgentId(item.sessionId);
      nextCache.set(agentId, { ...item, agentId });
      const alreadyLinked = Boolean(doc.sessions?.[item.sessionId]) || liveBySid.has(item.sessionId);
      if (alreadyLinked) continue;
      candidates.push({
        agentId,
        title: item.title,
        provider: item.provider,
        state: item.state,
        relativePath: item.relativePath,
        connectionMode: 'orca-direct',
        alreadyLinked: false,
        groupIds: getSessionGroupIds(doc, item.sessionId),
      });
    }
    candidateCache = nextCache;
    candidateFetchedAt = Date.now();
    return { ok: true, candidates };
  }

  async function resolveCandidate(agentId) {
    if (candidateCache.has(agentId) && (Date.now() - candidateFetchedAt) < CANDIDATE_TTL_MS) {
      return candidateCache.get(agentId);
    }
    await fetchOrcaCandidates({ force: true });
    return candidateCache.get(agentId) ?? null;
  }

  async function pruneOrphans(canvas) {
    if (!profileDir || !canvas) return;
    const res = await pruneOrphanGroupBindings({ projectDir, profileDir, projectId, canvas }).catch(() => null);
    if (res?.doc) {
      cachedDoc = res.doc;
      if (res.pruned?.length) broadcastAgents?.(snapshot());
    }
  }

  const launchHandlers = createAgentLaunchHandlers({
    projectDir,
    profileDir,
    projectId,
    hostAdapter,
    directManager,
    presenceHub,
    notifyChangesUpdated,
    refreshFromOrca,
    reloadDoc,
    snapshot,
    listRoutingCandidates,
    broadcastAgents,
    markLaunching,
    clearLaunching,
    assertWriteOrigin,
    readJsonBody,
    SessionApiError,
  });

  return {
    getSessionDoc: () => cachedDoc,
    reloadDoc,
    snapshot,
    listRoutingCandidates,
    refreshFromOrca,
    pruneOrphans,
    markLaunching,
    clearLaunching,
    noteClientActivity,
    handleAgentHeartbeat,
    handleAgentRemoved,
    reconcileOrphanBuilding,
    close,
    async handleSessionRoute(request, subpath, origin, { verifyPageToken } = {}) {
      try {
        if (subpath === '/api/agents/orca-catalog') {
          return await launchHandlers.handleCatalog(request);
        }
        if (subpath === '/api/agents/orca-models') {
          return await launchHandlers.handleModels(request);
        }
        if (subpath === '/api/agents/sessions/launch') {
          return await launchHandlers.handleLaunch(request, origin, { verifyPageToken });
        }
        if (subpath === '/api/agents/orca-candidates') {
          if (request.method !== 'GET') {
            return { status: 405, headers: { Allow: 'GET' }, body: { message: '请求方法不受支持' } };
          }
          const result = await fetchOrcaCandidates({ force: true });
          return { status: result.ok ? 200 : 502, body: result };
        }

        if (subpath === '/api/agents/sessions/link') {
          if (request.method !== 'POST') {
            return { status: 405, headers: { Allow: 'POST' }, body: { message: '请求方法不受支持' } };
          }
          assertWriteOrigin(request, origin, { verifyPageToken });
          if (!profileDir) throw new SessionApiError(422, 'PROFILE_DIR_MISSING', '缺少本机配置目录，无法保存会话登记');
          const body = await readJsonBody(request);
          const agentIds = Array.isArray(body?.agentIds)
            ? body.agentIds.filter(id => typeof id === 'string' && id.trim())
            : (typeof body?.agentId === 'string' && body.agentId.trim() ? [body.agentId.trim()] : []);
          if (!agentIds.length) throw new SessionApiError(422, 'INVALID_AGENT_ID', '请选择要关联的 Orca 会话');
          const hasGroup = Object.hasOwn(body ?? {}, 'groupId');
          const groupId = hasGroup ? body.groupId : undefined;
          if (hasGroup && groupId !== null && !normalizeGroupKey(groupId)) {
            throw new SessionApiError(422, 'INVALID_GROUP_ID', '场景分组 ID 无效');
          }
          for (const id of agentIds) {
            const candidate = await resolveCandidate(id);
            if (!candidate) {
              throw new SessionApiError(404, 'CANDIDATE_NOT_FOUND', `未找到属于当前项目的 Orca 会话：${id}`);
            }
            cachedDoc = await upsertAgentSession({
              projectDir,
              profileDir,
              projectId,
              session: {
                sessionId: candidate.sessionId,
                agentId: candidate.agentId,
                origin: 'linked',
                provider: candidate.provider,
                label: candidate.title,
              },
              bindGroupId: groupId,
            });
            const candidateSid = normalizeOrcaSessionId(candidate.sessionId);
            if (candidateSid) {
              orcaMetaBySession.set(candidateSid, {
                title: candidate.title ?? null,
                provider: candidate.provider ?? null,
                state: typeof candidate.state === 'string' ? candidate.state.trim().toLowerCase() : null,
              });
            }
          }
          const nextSnap = snapshot();
          broadcastAgents?.(nextSnap);
          return { status: 200, body: { ok: true, ...nextSnap } };
        }

        if (subpath === '/api/agents/sessions/bind') {
          if (request.method !== 'POST') {
            return { status: 405, headers: { Allow: 'POST' }, body: { message: '请求方法不受支持' } };
          }
          assertWriteOrigin(request, origin, { verifyPageToken });
          if (!profileDir) throw new SessionApiError(422, 'PROFILE_DIR_MISSING', '缺少本机配置目录，无法保存场景绑定');
          const body = await readJsonBody(request);
          const groupId = body?.groupId ?? null;
          if (groupId !== null && !normalizeGroupKey(groupId)) {
            throw new SessionApiError(422, 'INVALID_GROUP_ID', '场景分组 ID 无效');
          }
          const targetAgentId = typeof body?.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : null;
          let sessionId = null;
          let sessionMeta = null;
          if (targetAgentId) {
            const live = agentRegistry.getRoutingCandidate(targetAgentId);
            if (live?.sessionId) {
              sessionId = live.sessionId;
              sessionMeta = {
                agentId: live.agentId,
                origin: 'mcp',
                provider: live.agentType,
                label: live.sessionTitle || live.name,
              };
            }
          }
          const mode = ['replace', 'add', 'switch'].includes(body?.mode) ? body.mode : 'replace';
          try {
            cachedDoc = await bindGroupSession({
              projectDir,
              profileDir,
              projectId,
              groupId,
              sessionId,
              agentId: targetAgentId,
              sessionMeta,
              mode,
            });
          } catch (error) {
            throw new SessionApiError(422, 'BIND_FAILED', error.message || '绑定场景会话失败');
          }
          const nextSnap = snapshot();
          broadcastAgents?.(nextSnap);
          return { status: 200, body: { ok: true, ...nextSnap } };
        }

        if (subpath === '/api/agents/sessions/unlink') {
          if (request.method !== 'POST') {
            return { status: 405, headers: { Allow: 'POST' }, body: { message: '请求方法不受支持' } };
          }
          assertWriteOrigin(request, origin, { verifyPageToken });
          if (!profileDir) throw new SessionApiError(422, 'PROFILE_DIR_MISSING', '缺少本机配置目录');
          const body = await readJsonBody(request);
          const targetAgentId = typeof body?.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : null;
          if (!targetAgentId) throw new SessionApiError(422, 'INVALID_AGENT_ID', '请指定要断开的会话');
          const res = await unlinkAgentSession({ projectDir, profileDir, projectId, agentId: targetAgentId });
          if (res.doc) cachedDoc = res.doc;
          const nextSnap = snapshot();
          broadcastAgents?.(nextSnap);
          return { status: 200, body: { ok: true, removed: res.removed, ...nextSnap } };
        }

        return null;
      } catch (error) {
        if (error instanceof SessionApiError) {
          return { status: error.status, body: { code: error.code, message: error.message } };
        }
        throw error;
      }
    },
    async handleAgentsRoute(request, subpath, origin, { verifyPageToken, readOptionalJson } = {}) {
      if (subpath === '/api/agents/refresh') {
        if (request.method !== 'POST') return { status: 405, headers: { Allow: 'POST' }, body: { message: '请求方法不受支持' } };
        if (request.headers.origin !== undefined && request.headers.origin !== origin) {
          return { status: 403, body: { message: 'Origin 不匹配' } };
        }
        const result = await refreshFromOrca({ force: false });
        return { status: 200, body: { ok: true, ...result, ...snapshot() } };
      }
      const sessionRes = await this.handleSessionRoute(request, subpath, origin, { verifyPageToken });
      if (sessionRes) return sessionRes;
      if (subpath === '/api/agents' && request.method === 'GET') {
        await reloadDoc();
        noteClientActivity();
        const persistedIds = Object.keys(cachedDoc?.sessions ?? {});
        const hasMissingOrcaMeta = persistedIds.some(sid => !orcaMetaBySession.has(sid));
        if (
          persistedIds.length > 0
          && hasMissingOrcaMeta
          && typeof hostAdapter?.listSessions === 'function'
        ) {
          void refreshFromOrca({ force: false }).catch(() => {});
        }
        return { status: 200, body: snapshot() };
      }
      const resolveBoundAgent = async agentId => {
        if (!profileDir || !agentId || typeof readOptionalJson !== 'function') return null;
        const profile = await readOptionalJson(path.join(profileDir, 'profile.json'));
        if (!profile) return null;
        const collected = collectBoundAgents({ profile, projectId });
        return collected.ok ? (collected.agents.get(agentId) ?? null) : null;
      };
      const res = await handleAgents(agentRegistry, request, subpath, origin, { resolveBoundAgent });
      if (res.status === 200 && subpath === '/api/agents' && request.method === 'POST') {
        broadcastAgents?.(snapshot());
      }
      return res;
    },
  };
}
