// @ts-check
import { resolveBotAvatarUrlForAgent } from './host-bots.mjs';
import { extractOrcaSessionTitle } from './host-wakeup-bindings.mjs';
import { normalizeOrcaSessionId } from './orca-workspace.mjs';
import { expectedOrcaAgentId, isPlainObject as isObject } from './runtime-utils.mjs';

export function createOrcaTitleResolvers(/** @type {any} */ hostAdapter) {
  const resolveSessionTitle = async (/** @type {{ sessionId?: string }} */ { sessionId }) => {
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

const AGENT_PALETTE = ['#C83722', '#D96B5C', '#B2A51C', '#4B8B32', '#147E72', '#435AA8'];
const SETTLED_ORCA_STATES = new Set(['done', 'idle', 'completed', 'error', 'stopped']);

export function pickAgentSessionColor(/** @type {unknown} */ agentId) {
  let hash = 2166136261;
  for (const ch of String(agentId ?? '')) {
    hash = Math.imul(hash ^ (ch.codePointAt(0) ?? 0), 16777619);
  }
  return AGENT_PALETTE[(hash >>> 0) % AGENT_PALETTE.length];
}

/** @param {{ emptyAgentSessionsDoc: any, getSessionGroupIds: any, isLongConversationSession: any, normalizeGroupSlot: any }} deps */
export function createSessionViewHelpers({
  emptyAgentSessionsDoc,
  getSessionGroupIds,
  isLongConversationSession,
  normalizeGroupSlot,
}) {
  /** @param {Record<string, any>} [opts] */
  function mergeAgentsWithSessions({
    liveCandidates = [],
    sessionDoc = null,
    orcaSessionMeta = null,
    launchingSessions = null,
    nowMs = Date.now(),
    includeSessionId = false,
  } = {}) {
    const doc = isObject(sessionDoc) ? sessionDoc : emptyAgentSessionsDoc(null);
    const bySessionId = new Map();
    /** @type {any[]} */
    const extraNoSession = [];

    for (const live of liveCandidates ?? []) {
      if (!live?.agentId) continue;
      const sid = normalizeOrcaSessionId(live.sessionId);
      const persisted = sid ? doc.sessions?.[sid] ?? null : null;
      const orcaMeta = sid && orcaSessionMeta instanceof Map ? orcaSessionMeta.get(sid) : null;
      const groupIds = sid ? getSessionGroupIds(doc, sid) : [];
      const avatarUrl = resolveBotAvatarUrlForAgent(live);
      const entry = {
        agentId: live.agentId,
        agentType: live.agentType ?? persisted?.provider ?? orcaMeta?.provider ?? null,
        name: live.name || persisted?.label || orcaMeta?.title || live.agentId,
        color: live.color || pickAgentSessionColor(live.agentId),
        ...(avatarUrl ? { avatarUrl } : {}),
        canWake: Boolean(sid),
        connectionMode: 'mcp',
        launching: false,
        origin: persisted?.origin ?? 'mcp',
        provider: persisted?.provider ?? orcaMeta?.provider ?? live.agentType ?? null,
        model: persisted?.model ?? null,
        effort: persisted?.effort ?? null,
        groupIds,
        turnCount: persisted?.turnCount ?? 0,
        longConversationHint: isLongConversationSession(persisted),
        sessionTitle: live.sessionTitle ?? orcaMeta?.title ?? persisted?.label ?? null,
        orcaState: orcaMeta?.state ?? null,
        lastBoardId: live.lastBoardId ?? null,
        lastSceneId: live.lastSceneId ?? null,
        recentBoardIds: Array.isArray(live.recentBoardIds) ? [...live.recentBoardIds] : [],
        recentSceneIds: Array.isArray(live.recentSceneIds) ? [...live.recentSceneIds] : [],
        connectedAt: live.connectedAt ?? persisted?.createdAt ?? null,
        ...(includeSessionId ? { sessionId: sid } : {}),
      };
      if (sid) bySessionId.set(sid, entry);
      else extraNoSession.push(entry);
    }

    const hasOrcaSnapshot = orcaSessionMeta instanceof Map && orcaSessionMeta.size > 0;

    for (const persisted of Object.values(doc.sessions ?? {})) {
      if (!persisted?.sessionId) continue;
      const sid = normalizeOrcaSessionId(persisted.sessionId);
      if (!sid || bySessionId.has(sid)) continue;
      const orcaMeta = orcaSessionMeta instanceof Map ? orcaSessionMeta.get(sid) : null;
      const rawLaunching = launchingSessions instanceof Map ? launchingSessions.get(sid) : null;
      const orcaSettled = Boolean(orcaMeta?.state && SETTLED_ORCA_STATES.has(orcaMeta.state));
      const isLaunching = Boolean(rawLaunching && rawLaunching.expiresAt > nowMs && !orcaSettled);
      if (hasOrcaSnapshot && !orcaMeta && !isLaunching) continue;
      const agentId = persisted.agentId || expectedOrcaAgentId(sid);
      const groupIds = getSessionGroupIds(doc, sid);
      const provider = persisted.provider ?? orcaMeta?.provider ?? null;
      const title = orcaMeta?.title ?? persisted.label ?? null;
      const avatarUrl = resolveBotAvatarUrlForAgent({ ...persisted, agentId });
      bySessionId.set(sid, {
        agentId,
        agentType: provider,
        name: title || provider || agentId,
        color: pickAgentSessionColor(agentId),
        ...(avatarUrl ? { avatarUrl } : {}),
        canWake: true,
        connectionMode: 'orca-direct',
        launching: isLaunching,
        ...(isLaunching ? {
          working: true,
          action: rawLaunching.hasPrompt ? 'thinking' : 'starting',
        } : {}),
        origin: persisted.origin ?? 'linked',
        provider,
        model: persisted.model ?? null,
        effort: persisted.effort ?? null,
        groupIds,
        turnCount: persisted.turnCount ?? 0,
        longConversationHint: isLongConversationSession(persisted),
        inOrcaSessions: hasOrcaSnapshot ? Boolean(orcaMeta) : (orcaMeta ? true : null),
        sessionTitle: title,
        orcaState: orcaMeta?.state ?? (isLaunching ? (rawLaunching.hasPrompt ? 'thinking' : 'starting') : null),
        lastBoardId: isLaunching ? (rawLaunching.boardId ?? null) : null,
        lastSceneId: isLaunching ? (rawLaunching.sceneId ?? null) : null,
        recentBoardIds: [],
        recentSceneIds: [],
        connectedAt: persisted.createdAt ?? null,
        ...(includeSessionId ? { sessionId: sid } : {}),
      });
    }

    if (launchingSessions instanceof Map) {
      for (const [rawSid, rawLaunching] of launchingSessions.entries()) {
        const sid = normalizeOrcaSessionId(rawSid);
        if (!sid || bySessionId.has(sid) || !rawLaunching || rawLaunching.expiresAt <= nowMs) continue;
        const agentId = rawLaunching.agentId || expectedOrcaAgentId(sid);
        const provider = rawLaunching.provider ?? null;
        const title = rawLaunching.label ?? provider ?? agentId;
        const avatarUrl = resolveBotAvatarUrlForAgent({ ...rawLaunching, agentId });
        bySessionId.set(sid, {
          agentId,
          agentType: provider,
          name: title,
          color: pickAgentSessionColor(agentId),
          ...(avatarUrl ? { avatarUrl } : {}),
          canWake: true,
          connectionMode: 'orca-direct',
          launching: true,
          working: true,
          action: rawLaunching.hasPrompt ? 'thinking' : 'starting',
          origin: 'canvas',
          provider,
          model: rawLaunching.model ?? null,
          effort: rawLaunching.effort ?? null,
          groupIds: rawLaunching.sceneId ? [rawLaunching.sceneId] : [],
          turnCount: 0,
          longConversationHint: false,
          inOrcaSessions: true,
          sessionTitle: title,
          orcaState: rawLaunching.hasPrompt ? 'thinking' : 'starting',
          lastBoardId: rawLaunching.boardId ?? null,
          lastSceneId: rawLaunching.sceneId ?? null,
          recentBoardIds: [],
          recentSceneIds: [],
          connectedAt: rawLaunching.startedAt ? new Date(rawLaunching.startedAt).toISOString() : null,
          ...(includeSessionId ? { sessionId: sid } : {}),
        });
      }
    }

    return [...bySessionId.values(), ...extraNoSession];
  }

  function summarizeGroupSessions(/** @type {any} */ sessionDoc) {
    /** @type {Record<string, any>} */
    const out = {};
    if (!isObject(sessionDoc?.groups)) return out;
    for (const [key, rawSlot] of Object.entries(sessionDoc.groups)) {
      const slot = normalizeGroupSlot(rawSlot, sessionDoc.sessions ?? {});
      if (!slot) continue;
      const toAgentId = (/** @type {string} */ sid) => sessionDoc.sessions?.[sid]?.agentId || expectedOrcaAgentId(sid);
      const activeAgentId = toAgentId(slot.activeSessionId);
      const agentIds = slot.sessionIds.map(toAgentId).filter(Boolean);
      if (activeAgentId && agentIds.length) {
        out[key] = { activeAgentId, agentIds };
      }
    }
    return out;
  }

  return { mergeAgentsWithSessions, summarizeGroupSessions };
}
