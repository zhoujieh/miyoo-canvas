// @ts-check
import { formatErrorMessage } from '@miyoo/schema/errors';
import { findSessionByAgentId } from './agent-sessions.mjs';
import { evaluateAgentSessionsState } from './bot-session-leases.mjs';
import { expectedOrcaAgentId, extractOrcaSessionTitle } from './host-wakeup.mjs';
import { reconcileOrphanBuildingBoards } from './orca-presence-observer.mjs';
import { normalizeOrcaSessionId } from './orca-workspace.mjs';
import { DONE_LINGER_TTL_MS } from '../collab/presence.mjs';

const ORCA_CLIENT_ACTIVE_WINDOW_MS = 15_000;
const DEFAULT_BATCH_START_GRACE_MS = 15_000;
const DEFAULT_BOT_HANDOFF_CONFIRM_CYCLES = 2;
const GRACEFUL_SETTLED_ORCA_STATES = new Set(['done', 'completed', 'idle']);
const IMMEDIATE_SETTLED_ORCA_STATES = new Set(['error', 'stopped']);
export const ALL_SETTLED_ORCA_STATES = new Set([...GRACEFUL_SETTLED_ORCA_STATES, ...IMMEDIATE_SETTLED_ORCA_STATES]);

/** @param {string} scope @param {unknown} error */
export function logSessionError(scope, error) {
  console.warn(`[miyoo-agent-sessions] ${scope}: ${formatErrorMessage(error)}`);
}

const extractTitleDynamic = /** @type {(item: any, sid?: string | null) => string | null} */ (extractOrcaSessionTitle);

/**
 * 将宿主返回的 Orca 会话数组规整为 sessionId -> meta 映射。
 * @param {any[]} agents
 * @returns {Map<string, { title: string | null, provider: string | null, state: string | null }>}
 */
export function parseOrcaSessionsMeta(agents) {
  const nextMeta = new Map();
  for (const item of agents) {
    const sid = normalizeOrcaSessionId(
      item?.orcaSessionId ?? item?.chatSessionId ?? item?.sessionId ?? item?.id,
    );
    if (!sid) continue;
    nextMeta.set(sid, {
      title: extractTitleDynamic(item, sid) ?? null,
      provider: typeof item.agent === 'string'
        ? item.agent
        : (typeof item.provider === 'string' ? item.provider : null),
      state: typeof item.state === 'string' ? item.state.trim().toLowerCase() : null,
    });
  }
  return nextMeta;
}

/**
 * 汇总当前已知的 agentId -> Set<orcaSessionId> 映射（支持多会话 Bot 租约集与回执关联会话）。
 * @param {{
 *   liveCandidates: any[],
 *   sessionDoc: any,
 *   observedSessionsByAgentId: Map<string, Set<string>>,
 *   botSessionIdsByAgentId?: Map<string, Set<string>> | null,
 *   prevMeta: Map<string, any>,
 *   nextMeta: Map<string, any>,
 * }} input
 * @returns {Map<string, Set<string>>}
 */
function buildSessionIdsByAgentMap({
  liveCandidates,
  sessionDoc,
  observedSessionsByAgentId,
  botSessionIdsByAgentId = null,
  prevMeta,
  nextMeta,
}) {
  /** @type {Map<string, Set<string>>} */
  const sidsByAgentId = new Map();
  const add = (/** @type {string | null | undefined} */ agentId, /** @type {string | null | undefined} */ rawSid) => {
    const sid = normalizeOrcaSessionId(rawSid);
    if (!sid || !agentId) return;
    let set = sidsByAgentId.get(agentId);
    if (!set) {
      set = new Set();
      sidsByAgentId.set(agentId, set);
    }
    set.add(sid);
  };
  const recordObserved = (/** @type {string} */ agentId, /** @type {string} */ sid) => {
    let set = observedSessionsByAgentId.get(agentId);
    if (!set) {
      set = new Set();
      observedSessionsByAgentId.set(agentId, set);
    }
    set.add(sid);
  };
  for (const [agentId, sids] of observedSessionsByAgentId.entries()) {
    for (const sid of sids) add(agentId, sid);
  }
  for (const candidate of liveCandidates) {
    if (!candidate?.agentId) continue;
    for (const rawSid of candidate.activeSessionIds ?? []) {
      const sid = normalizeOrcaSessionId(rawSid);
      if (sid) {
        add(candidate.agentId, sid);
        recordObserved(candidate.agentId, sid);
      }
    }
    const sid = normalizeOrcaSessionId(candidate?.sessionId);
    if (sid) {
      add(candidate.agentId, sid);
      recordObserved(candidate.agentId, sid);
    }
  }
  for (const persisted of Object.values(sessionDoc?.sessions ?? {})) {
    add(persisted?.agentId, persisted?.sessionId);
  }
  if (botSessionIdsByAgentId instanceof Map) {
    for (const [agentId, sids] of botSessionIdsByAgentId.entries()) {
      for (const sid of sids) add(agentId, sid);
    }
  }
  for (const sid of new Set([...prevMeta.keys(), ...nextMeta.keys()])) {
    const fallbackId = expectedOrcaAgentId(sid);
    if (fallbackId && !sidsByAgentId.has(fallbackId)) add(fallbackId, sid);
  }
  return sidsByAgentId;
}

/**
 * 构造平滑结束的在线态载荷（保留定位字段、清理构建租约）。
 * @param {any} live
 */
function buildDonePresencePayload(live) {
  const liveTargets = Array.isArray(live.targets) ? live.targets : [];
  const cleanedTargets = liveTargets.length > 0
    ? liveTargets
        .filter((/** @type {any} */ t) => t && t.action !== 'idle')
        .map((/** @type {any} */ { expiresAt: _expiresAt, buildingLease: _bl, leaseStartedAt: _ls, ...rest }) => ({
          ...rest,
          action: 'done',
          ttlMs: DONE_LINGER_TTL_MS,
        }))
    : undefined;
  return {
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
  };
}

/** @param {Map<string, Set<string>>} observedSessionsByAgentId @param {string} agentId @param {string[]} missingSids */
function removeMissingObservedSessions(observedSessionsByAgentId, agentId, missingSids) {
  if (!missingSids.length) return;
  const observedSet = observedSessionsByAgentId.get(agentId);
  if (!observedSet) return;
  for (const sid of missingSids) observedSet.delete(sid);
  if (observedSet.size === 0) observedSessionsByAgentId.delete(agentId);
}

/** @param {Map<string, any>} map @param {any[]} livePresence */
function pruneInactiveLifecycles(map, livePresence) {
  if (!livePresence.length) {
    map.clear();
    return false;
  }
  const activeIds = new Set(livePresence.filter(l => l?.agentId && l.action !== 'done' && l.action !== 'idle').map(l => l.agentId));
  for (const agentId of [...map.keys()]) {
    if (!activeIds.has(agentId)) map.delete(agentId);
  }
  return true;
}

/** @param {any} live @param {Set<string>} sids @param {Map<string, any>} nextMeta @param {Record<string, any>} ctx */
function settleOneLivePresence(live, sids, nextMeta, ctx) {
  const {
    presenceHub,
    directManager,
    observedSessionsByAgentId,
    endedAgentIds,
    presenceLifecycleByAgentId,
    batchStartGraceMs,
    botHandoffConfirmCycles,
    now,
  } = ctx;
  const batchKey = typeof live.batchId === 'string' && live.batchId ? live.batchId : null;
  let lifecycle = presenceLifecycleByAgentId.get(live.agentId);
  if (!lifecycle || lifecycle.batchKey !== batchKey) {
    lifecycle = { batchKey, firstSeenAt: now, sawWorking: false, gracefulStreak: 0 };
    presenceLifecycleByAgentId.set(live.agentId, lifecycle);
  }
  const status = evaluateAgentSessionsState(sids, nextMeta, {
    directManager, gracefulStates: GRACEFUL_SETTLED_ORCA_STATES, immediateStates: IMMEDIATE_SETTLED_ORCA_STATES,
  });
  if (status.hasActiveDirect) {
    lifecycle.sawWorking = true;
    lifecycle.gracefulStreak = 0;
    return false;
  }
  if (status.hasWorking) {
    lifecycle.sawWorking = true;
    lifecycle.gracefulStreak = 0;
    presenceHub.touchAgent?.(live.agentId, { ttlMs: 15_000 });
    return false;
  }
  if (status.hasUnknownActive) {
    lifecycle.gracefulStreak = 0;
    return false;
  }
  if (status.allImmediateOrMissing) {
    presenceLifecycleByAgentId.delete(live.agentId);
    removeMissingObservedSessions(observedSessionsByAgentId, live.agentId, status.missingSids);
    if (!presenceHub.removeIfPresent?.(live.agentId)) return false;
    endedAgentIds.add(live.agentId);
    return true;
  }
  if (!status.hasGraceful) return false;
  const isBot = typeof live.agentId === 'string' && live.agentId.startsWith('bot:');
  // 启动宽限期：带 batchId 且尚未观测到任一会话进入 working 时，宽限期内严禁因旧 done/idle 秒杀光标
  if (batchKey && !lifecycle.sawWorking && (now - lifecycle.firstSeenAt) < batchStartGraceMs) {
    lifecycle.gracefulStreak = 0;
    return false;
  }
  // Bot 转交防抖：曾观测到 working 后回到 done/idle 时，需连续多个同步周期确认全部会话均非 working
  if (isBot && lifecycle.sawWorking && botHandoffConfirmCycles > 1) {
    lifecycle.gracefulStreak += 1;
    if (lifecycle.gracefulStreak < botHandoffConfirmCycles) return false;
  }
  presenceLifecycleByAgentId.delete(live.agentId);
  try {
    presenceHub.upsert(buildDonePresencePayload(live));
    endedAgentIds.add(live.agentId);
    return true;
  } catch (error) {
    logSessionError('settleFinishedOrcaPresence-upsert', error);
    return false;
  }
}

/** 维护 agentId -> Set<orcaSessionId> 并提供兼容的单值视图。 */
function createObservedSessionsTracker() {
  /** @type {Map<string, Set<string>>} */
  const map = new Map();
  /** @param {string} agentId @param {string | null | undefined} rawSid */
  function record(agentId, rawSid) {
    const sid = normalizeOrcaSessionId(rawSid);
    if (!agentId || !sid) return null;
    let set = map.get(agentId);
    if (!set) {
      set = new Set();
      map.set(agentId, set);
    }
    set.add(sid);
    return sid;
  }
  /** 兼容视图：返回/更新每个 agentId 最近观测到的 sessionId */
  const view = {
    /** @param {string} agentId */
    get(agentId) {
      const set = map.get(agentId);
      return set && set.size > 0 ? [...set].at(-1) : undefined;
    },
    /** @param {string} agentId @param {string} sid */
    set(agentId, sid) {
      record(agentId, sid);
      return view;
    },
    /** @param {string} agentId */
    delete(agentId) {
      return map.delete(agentId);
    },
    clear() {
      map.clear();
    },
  };
  return { map, record, view };
}

/**
 * 维护项目的 Orca 同步定时器、启动中临时会话状态、在线态收尾与孤立构建画板对账。
 * @param {{
 *   effectiveDescDir: string | null,
 *   agentRegistry: any,
 *   hostAdapter: any,
 *   directManager: any,
 *   presenceHub: any,
 *   layoutGuard: any,
 *   hasActiveClients: (() => boolean) | null,
 *   syncIntervalMs: number,
 *   orphanReconcileDelayMs: number,
 *   batchStartGraceMs?: number,
 *   botHandoffConfirmCycles?: number,
 *   getCachedDoc: () => any,
 *   getOrcaMeta: () => Map<string, any>,
 *   getLastOrcaSyncAt: () => number,
 *   refreshFromOrca: (opts?: { force?: boolean }) => Promise<any>,
 *   snapshot: () => any,
 *   broadcastAgents?: ((snap: any) => void) | null,
 * }} deps
 */
export function createAgentSessionsPresenceSync(deps) {
  const {
    effectiveDescDir, agentRegistry, hostAdapter, directManager, presenceHub, layoutGuard,
    hasActiveClients, syncIntervalMs, orphanReconcileDelayMs,
    batchStartGraceMs = DEFAULT_BATCH_START_GRACE_MS,
    botHandoffConfirmCycles = DEFAULT_BOT_HANDOFF_CONFIRM_CYCLES,
    getCachedDoc, getOrcaMeta, getLastOrcaSyncAt, refreshFromOrca, snapshot, broadcastAgents,
  } = deps;

  /** @type {ReturnType<typeof setTimeout> | null} */
  let syncTimer = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let orphanReconcileTimer = null;
  let lastClientActivityAt = 0;
  let closed = false;
  /** @type {Map<string, any>} */
  const launchingSessions = new Map();
  /** @type {Map<string, ReturnType<typeof setTimeout>>} */
  const launchingTimers = new Map();
  const { map: observedSessionsByAgentId, record: recordObservedSession, view: observedSessionByAgentId } = createObservedSessionsTracker();
  /** @type {Set<string>} */
  const pendingEndedAgentIds = new Set();
  /** @type {Map<string, { batchKey: string | null, firstSeenAt: number, sawWorking: boolean, gracefulStreak: number }>} */
  const presenceLifecycleByAgentId = new Map();

  /** @param {Iterable<string> | null} [extraEndedAgentIds] */
  async function reconcileOrphanBuilding(extraEndedAgentIds = null) {
    if (!effectiveDescDir) return { cleanedBoardIds: [], interruptedBoardIds: [] };
    const ended = new Set(pendingEndedAgentIds);
    pendingEndedAgentIds.clear();
    if (Array.isArray(extraEndedAgentIds) || extraEndedAgentIds instanceof Set) {
      for (const id of extraEndedAgentIds) {
        if (typeof id === 'string' && id.trim()) ended.add(id.trim());
      }
    }
    const reconcileDynamic = /** @type {(args: Record<string, any>) => Promise<any>} */ (reconcileOrphanBuildingBoards);
    return reconcileDynamic({
      descDir: effectiveDescDir,
      presenceHub,
      layoutGuard,
      endedAgentIds: ended.size > 0 ? ended : null,
    }).catch((/** @type {unknown} */ error) => {
      logSessionError('reconcileOrphanBuilding', error);
      return { cleanedBoardIds: [], interruptedBoardIds: [] };
    });
  }

  /** @param {Iterable<string> | null} [endedAgentIds] */
  function scheduleOrphanReconcile(endedAgentIds = null) {
    if (Array.isArray(endedAgentIds) || endedAgentIds instanceof Set) {
      for (const id of endedAgentIds) {
        if (typeof id === 'string' && id.trim()) pendingEndedAgentIds.add(id.trim());
      }
    }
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
      void refreshFromOrca({ force: false })
        .catch((/** @type {unknown} */ error) => logSessionError('scheduleSyncTick-refresh', error))
        .finally(() => {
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
    if (lastClientActivityAt - getLastOrcaSyncAt() >= syncIntervalMs) {
      void refreshFromOrca({ force: false })
        .catch((/** @type {unknown} */ error) => logSessionError('noteClientActivity-refresh', error));
    }
    scheduleSyncTick();
  }

  /**
   * 对比前后 Orca 会话元信息，对全部关联会话均已结束且无活跃 directManager 等待的 Agent 收尾在线态。
   * 解除旧版对 `live.batchId || live.itemId || hasActiveChangeTarget` 的永久豁免死锁，根治 Bot 漏调 report 后的 60s 僵尸悬留。
   * @param {Map<string, any>} prevMeta
   * @param {Map<string, any>} nextMeta
   * @param {{ botSessionIdsByAgentId?: Map<string, Set<string>> | null, now?: number }} [opts]
   */
  function settleFinishedOrcaPresence(prevMeta, nextMeta, { botSessionIdsByAgentId = null, now = Date.now() } = {}) {
    if (!presenceHub || typeof presenceHub.snapshot !== 'function' || typeof presenceHub.upsert !== 'function') return 0;
    const livePresence = presenceHub.snapshot()?.agents ?? [];
    if (!pruneInactiveLifecycles(presenceLifecycleByAgentId, livePresence)) return 0;
    const sidsByAgentId = buildSessionIdsByAgentMap({
      liveCandidates: agentRegistry.listRoutingCandidates(),
      sessionDoc: getCachedDoc(),
      observedSessionsByAgentId,
      botSessionIdsByAgentId,
      prevMeta,
      nextMeta,
    });
    let settled = 0;
    let needsOrphanReconcile = false;
    const endedAgentIds = new Set();
    const ctx = { presenceHub, directManager, observedSessionsByAgentId, endedAgentIds, presenceLifecycleByAgentId, batchStartGraceMs, botHandoffConfirmCycles, now };

    for (const live of livePresence) {
      if (!live?.agentId || live.action === 'done' || live.action === 'idle') continue;
      const sids = sidsByAgentId.get(live.agentId);
      if (!sids || sids.size === 0) continue;
      if (settleOneLivePresence(live, sids, nextMeta, ctx)) {
        settled += 1;
        needsOrphanReconcile = true;
      }
    }
    if (needsOrphanReconcile) scheduleOrphanReconcile(endedAgentIds);
    return settled;
  }

  /** @param {string} agentId @param {string | null} [sessionId] */
  function handleAgentHeartbeat(agentId, sessionId = null) {
    if (!presenceHub || !agentId) return false;
    const sid = recordObservedSession(agentId, sessionId) ?? observedSessionByAgentId.get(agentId) ?? null;
    if (sid) {
      const state = getOrcaMeta().get(sid)?.state ?? null;
      if (state && ALL_SETTLED_ORCA_STATES.has(state)) {
        const observedSet = observedSessionsByAgentId.get(agentId);
        const anyOtherWorking = observedSet
          ? [...observedSet].some(otherSid => otherSid !== sid && getOrcaMeta().get(otherSid)?.state === 'working')
          : false;
        if (!anyOtherWorking) return false;
      }
    }
    return Boolean(presenceHub.touchBuildingLeases?.(agentId));
  }

  /** @param {string} agentId */
  function handleAgentRemoved(agentId) {
    if (!agentId) return false;
    /** @type {Set<string>} */
    const sids = new Set(observedSessionsByAgentId.get(agentId) ?? []);
    const persistedSid = normalizeOrcaSessionId(findSessionByAgentId(getCachedDoc(), agentId)?.sessionId);
    if (persistedSid) sids.add(persistedSid);
    for (const sid of sids) {
      if (getOrcaMeta().get(sid)?.state === 'working') return false;
    }
    const removed = Boolean(presenceHub?.removeIfPresent?.(agentId));
    scheduleOrphanReconcile([agentId]);
    return removed;
  }

  /** @param {string} sid */
  function clearLaunchingTimer(sid) {
    const timer = launchingTimers.get(sid);
    if (timer) {
      clearTimeout(timer);
      launchingTimers.delete(sid);
    }
  }

  /** @param {any[]} [liveCandidates] */
  function pruneLaunching(liveCandidates = []) {
    const now = Date.now();
    const liveSids = new Set(liveCandidates.map(item => normalizeOrcaSessionId(item?.sessionId)).filter(Boolean));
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

  /** @param {string} sessionId @param {Record<string, any>} [meta] */
  function markLaunching(sessionId, meta = {}) {
    const sid = normalizeOrcaSessionId(sessionId);
    if (!sid) return;
    const now = Date.now();
    const expiresAt = Number.isFinite(meta.expiresAt) ? meta.expiresAt : (now + 45_000);
    launchingSessions.set(sid, { startedAt: now, ...meta, expiresAt });
    clearLaunchingTimer(sid);
    const timer = setTimeout(() => {
      launchingTimers.delete(sid);
      if (pruneLaunching(agentRegistry.listRoutingCandidates())) broadcastAgents?.(snapshot());
    }, Math.max(1, expiresAt - now + 10));
    timer.unref?.();
    launchingTimers.set(sid, timer);
  }

  /** @param {string} sessionId */
  function clearLaunching(sessionId) {
    const sid = normalizeOrcaSessionId(sessionId);
    if (!sid) return false;
    const existed = launchingSessions.delete(sid);
    clearLaunchingTimer(sid);
    if (existed) broadcastAgents?.(snapshot());
    return existed;
  }

  function close() {
    closed = true;
    stopSyncTimer();
    if (orphanReconcileTimer) {
      clearTimeout(orphanReconcileTimer);
      orphanReconcileTimer = null;
    }
    for (const timer of launchingTimers.values()) clearTimeout(timer);
    launchingTimers.clear();
    launchingSessions.clear();
    observedSessionByAgentId.clear();
    presenceLifecycleByAgentId.clear();
  }

  return {
    launchingSessions,
    observedSessionByAgentId,
    getObservedSessionsEntries: () => [...observedSessionsByAgentId.entries()],
    reconcileOrphanBuilding,
    noteClientActivity,
    settleFinishedOrcaPresence,
    handleAgentHeartbeat,
    handleAgentRemoved,
    pruneLaunching,
    markLaunching,
    clearLaunching,
    close,
  };
}
