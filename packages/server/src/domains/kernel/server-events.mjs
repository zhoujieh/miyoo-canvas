// @ts-check
import { existsSync } from 'node:fs';
import path from 'node:path';
import { disposeQuietly } from '@miyoo/schema/errors';
import { createAgentRegistry } from '../agents-host/agents.mjs';
import { createProjectAgentSessionsBridge } from '../agents-host/agent-sessions-api.mjs';
import { createAskUserHub } from '../collab/ask-user.mjs';
import { createComponentLibraryEventBridge } from '../collab/component-library-api.mjs';
import { writable } from '../changes/edits.mjs';
import { createLayoutGuard } from '../storage/layout-guard.mjs';
import { createPresenceHub } from '../collab/presence.mjs';
import { createPreviewHub } from './previews.mjs';
import { createDisabledLayoutGuard } from '../security-public/public-review-guard.mjs';
import { createProjectStateEngine } from '../storage/runtime-state-engine.mjs';
import { getPersistedStateRev, LEDGER_FILENAME, persistStateRev } from '../storage/sqlite-ledger.mjs';

export const SSE_MAX_BACKLOG_BYTES = 512 * 1024;
export const SSE_DRAIN_TIMEOUT_MS = 15_000;
export const SSE_HEARTBEAT_INTERVAL_MS = 25_000;
export const SSE_KEEPALIVE_DELAY_MS = 30_000;

/**
 * 创建每项目 SSE 有界背压广播中心：
 * - 每连接有界待发队列 + drain 恢复（告别 write 返回 false 一刀切杀连接）；
 * - 背压期同 turnId thread-stream 与 presence 折叠最新帧，delta 文档变更严格保序缓冲；
 * - 单连接积压超 512KB 或 15s 未 drain 判定慢死连接 destroy()；
 * - 存在活跃客户端时启用单个 25s .unref() `: ping\n\n` 心跳与 TCP keep-alive
 * @param {Record<string, any>} [opts]
 */
export function createSseBroadcastHub({
  maxBacklogBytes = SSE_MAX_BACKLOG_BYTES,
  drainTimeoutMs = SSE_DRAIN_TIMEOUT_MS,
  heartbeatIntervalMs = SSE_HEARTBEAT_INTERVAL_MS,
  keepAliveDelayMs = SSE_KEEPALIVE_DELAY_MS,
  onZeroClients = null,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval,
} = {}) {
  /** @type {Map<any, any>} */
  const clients = new Map();
  /** @type {any} */
  let heartbeatTimer = null;

  const syncHeartbeat = () => {
    if (clients.size === 0) {
      if (heartbeatTimer !== null) { clearIntervalImpl(heartbeatTimer); heartbeatTimer = null; }
      return;
    }
    if (heartbeatTimer === null && heartbeatIntervalMs > 0) {
      heartbeatTimer = setIntervalImpl(() => {
        if (clients.size === 0) { syncHeartbeat(); return; }
        broadcast(': ping\n\n', { coalesceKey: 'ping' });
      }, heartbeatIntervalMs);
      heartbeatTimer?.unref?.();
    }
  };

  /** @param {any} response @param {boolean} [notifyZero] */
  const untrackClient = (response, notifyZero = true) => {
    const state = clients.get(response);
    if (!state) return;
    state.closed = true;
    state.queue.length = 0;
    state.queuedBytes = 0;
    if (state.drainTimer !== null) { clearTimer(state.drainTimer); state.drainTimer = null; }
    response.off?.('drain', state.onDrain) ?? response.removeListener?.('drain', state.onDrain);
    clients.delete(response);
    syncHeartbeat();
    if (notifyZero && clients.size === 0) onZeroClients?.();
  };

  /** @param {any} state */
  const evictSlowClient = state => {
    untrackClient(state.response, true);
    try { state.response.destroy?.(); } catch { /* 忽略销毁期异常 */ }
  };

  /** @param {any} state */
  const armDrainTimer = state => {
    if (state.drainTimer !== null || !(drainTimeoutMs > 0)) return;
    state.drainTimer = setTimer(() => {
      state.drainTimer = null;
      if (!state.closed && state.backpressured) evictSlowClient(state);
    }, drainTimeoutMs);
    state.drainTimer?.unref?.();
  };

  /** @param {any} state @param {string} message @param {string | null} coalesceKey */
  const enqueueBacklog = (state, message, coalesceKey) => {
    if (coalesceKey === 'ping' && state.backpressured) return;
    const bytes = Buffer.byteLength(message, 'utf8');
    if (coalesceKey) {
      const idx = state.queue.findIndex((/** @type {any} */ item) => item.coalesceKey === coalesceKey);
      if (idx >= 0) {
        const nextBytes = state.queuedBytes - state.queue[idx].bytes + bytes;
        if (nextBytes > maxBacklogBytes) { evictSlowClient(state); return; }
        state.queuedBytes = nextBytes;
        state.queue[idx] = { message, bytes, coalesceKey };
        return;
      }
    }
    if (state.queuedBytes + bytes > maxBacklogBytes) { evictSlowClient(state); return; }
    state.queue.push({ message, bytes, coalesceKey });
    state.queuedBytes += bytes;
  };

  /** @param {any} state @param {string} message @param {{ coalesceKey?: string | null } | null} [meta] */
  const sendToClient = (state, message, meta = null) => {
    const { response } = state;
    if (state.closed || response.destroyed || response.writableEnded) { untrackClient(response, true); return; }
    const coalesceKey = meta?.coalesceKey ?? null;
    if (state.backpressured || state.queue.length > 0) { enqueueBacklog(state, message, coalesceKey); return; }
    let ok = true;
    try { ok = response.write(message); } catch { evictSlowClient(state); return; }
    if (ok === false) { state.backpressured = true; armDrainTimer(state); }
  };

  /** @param {string} message @param {{ coalesceKey?: string | null } | null} [meta] */
  function broadcast(message, meta = null) {
    for (const state of [...clients.values()]) sendToClient(state, message, meta);
  }

  /** @param {any} response @param {Array<string | [string, { coalesceKey?: string | null }]>} [initialFrames] */
  function register(response, initialFrames = []) {
    const sock = response.socket ?? response.connection ?? null;
    sock?.setKeepAlive?.(true, keepAliveDelayMs);
    /** @type {any} */
    const state = { response, backpressured: false, queue: [], queuedBytes: 0, drainTimer: null, closed: false, onDrain: null };
    state.onDrain = () => {
      if (state.closed || response.destroyed || response.writableEnded) { untrackClient(response, true); return; }
      if (state.drainTimer !== null) { clearTimer(state.drainTimer); state.drainTimer = null; }
      state.backpressured = false;
      while (state.queue.length > 0 && !state.closed) {
        const next = state.queue.shift();
        if (!next) break;
        state.queuedBytes = Math.max(0, state.queuedBytes - next.bytes);
        let ok = true;
        try { ok = response.write(next.message); } catch { evictSlowClient(state); return; }
        if (ok === false) { state.backpressured = true; armDrainTimer(state); break; }
      }
    };
    response.on?.('drain', state.onDrain);
    response.on('close', () => untrackClient(response, true));
    response.on?.('error', () => evictSlowClient(state));
    clients.set(response, state);
    syncHeartbeat();
    for (const frame of initialFrames) {
      if (state.closed) break;
      if (Array.isArray(frame)) sendToClient(state, frame[0], frame[1]);
      else sendToClient(state, frame, null);
    }
  }

  function disconnectAll(notifyZero = false) {
    for (const response of [...clients.keys()]) {
      untrackClient(response, false);
      try { response.end?.(); } catch { /* 忽略关闭期异常 */ }
    }
    syncHeartbeat();
    if (notifyZero) onZeroClients?.();
  }

  return { broadcast, register, disconnectAll, size: () => clients.size, hasActiveTimer: () => heartbeatTimer !== null };
}

/** @param {(message: string, meta?: { coalesceKey?: string | null } | null) => void} broadcast @param {boolean} isPublicReview */
function createFigmaProgressEmitter(broadcast, isPublicReview) {
  return (/** @type {any} */ payload) => {
    if (!payload || typeof payload !== 'object' || isPublicReview) return;
    const jobKey = typeof payload.jobId === 'string' && payload.jobId.trim() ? `figma-import:${payload.jobId.trim()}` : null;
    broadcast('event: figma-import-progress\ndata: ' + JSON.stringify(payload) + '\n\n', jobKey ? { coalesceKey: jobKey } : null);
  };
}

/** @param {string} name @param {Record<string, unknown>} data */
function formatNamedSse(name, data) {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** @param {(message: string) => void} broadcast @param {boolean} isPublicReview @param {{ rev?: number, etag?: string | null, patch?: Record<string, unknown> | null, ssePayload?: unknown }} event */
function broadcastFrameStateEvent(broadcast, isPublicReview, event) {
  if (!isPublicReview) {
    const op = typeof event.patch?.op === 'string' ? event.patch.op : 'frame_update';
    const action = typeof event.patch?.action === 'string'
      ? event.patch.action
      : (op === 'frame_create' ? 'created' : op === 'frame_delete' ? 'deleted' : op === 'frame_restore' ? 'restored' : 'updated');
    broadcast(formatNamedSse('frame', {
      rev: event.rev,
      etag: event.etag ?? null,
      op,
      action,
      frameId: event.patch?.frameId ?? null,
      ...(event.patch?.path ? { path: event.patch.path } : {}),
      ...(event.patch?.deleted !== undefined ? { deleted: event.patch.deleted } : {}),
    }));
  }
  broadcast('data: ' + JSON.stringify(event.ssePayload) + '\n\n');
}

/**
 * 构造 `stateEngine` 所需的持久化 `initialRev` 与 `onRevChange` 单调落盘回调。
 * @param {{ isPublicReview: boolean, descDir: string, projectDir: string | null, profileDir: string | null, layoutJournalDir?: string | null, resolveProfileDir: (() => string | null | undefined) | null }} opts
 */
function buildStateRevPersistenceOptions({ isPublicReview, descDir, projectDir, profileDir, layoutJournalDir = null, resolveProfileDir }) {
  if (isPublicReview) return { initialRev: 0, onRevChange: null };
  const resolveActiveProfile = () => (typeof resolveProfileDir === 'function' ? resolveProfileDir() : undefined)
    ?? profileDir
    ?? layoutJournalDir
    ?? null;
  const initialProfile = resolveActiveProfile();
  let sawProfileDir = Boolean(initialProfile && existsSync(initialProfile));
  let sawProfileJson = Boolean(initialProfile && existsSync(path.join(initialProfile, 'profile.json')));
  let sawLedgerDb = Boolean(initialProfile && existsSync(path.join(initialProfile, LEDGER_FILENAME)));
  let stopped = false;
  return {
    initialRev: initialProfile ? getPersistedStateRev({ projectDir, profileDir: initialProfile }) : 0,
    onRevChange: (/** @type {number} */ nextRev, /** @type {{ doc?: string, etag?: string | null, source?: string } | undefined} */ meta) => {
      if (stopped || (meta?.source === 'fs-watch' && meta?.etag === null) || (descDir && !existsSync(descDir))) return;
      const activeProfile = resolveActiveProfile();
      if (!activeProfile) return;
      const profileExists = existsSync(activeProfile);
      const dbPath = path.join(activeProfile, LEDGER_FILENAME);
      if ((sawProfileDir && !profileExists) || (sawLedgerDb && !existsSync(dbPath))) { stopped = true; return; }
      if (sawProfileJson && !existsSync(path.join(activeProfile, 'profile.json'))) return;
      const persisted = persistStateRev({ projectDir, profileDir: activeProfile, rev: nextRev });
      if (!persisted) { stopped = true; return; }
      if (existsSync(activeProfile)) sawProfileDir = true;
      if (existsSync(path.join(activeProfile, 'profile.json'))) sawProfileJson = true;
      if (existsSync(dbPath)) sawLedgerDb = true;
    },
  };
}

/**
 * @param {string} descDir
 * @param {Record<string, any>} [options]
 */
export function createProjectEvents(descDir, {
  projectDir = null,
  profileDir = null,
  resolveProfileDir = null,
  miyooHomeDir = undefined,
  layoutJournalDir = null,
  extraLayoutJournalDirs = [],
  projectId = null,
  hostAdapter = null,
  directManager = null,
  resolveSessionTitle = null,
  resolveSessionTitles = null,
  isPublicReview = false,
  sseOptions = undefined,
} = {}) {
  /** @type {any} */
  let sessionsBridge = null;
  const sseHub = createSseBroadcastHub({
    ...sseOptions,
    onZeroClients: () => { if (!isPublicReview) sessionsBridge?.noteClientActivity?.(); },
  });
  /** @param {string} message @param {{ coalesceKey?: string | null } | null} [meta] */
  const broadcast = (message, meta = null) => sseHub.broadcast(message, meta);

  /** @param {any} state */
  const presenceEvent = state => 'event: presence\ndata: ' + JSON.stringify(state) + '\n\n';
  /** @param {any} state */
  const agentsEvent = state => 'event: agents\ndata: ' + JSON.stringify(state) + '\n\n';
  const previewsEvent = /** @param {any} s */ s => 'event: previews\ndata: ' + JSON.stringify(s) + '\n\n';
  const safeAreaEvent = /** @param {any} s */ s => 'event: safe-area-status\ndata: ' + JSON.stringify(s) + '\n\n';
  const changesEvent = /** @param {any} s */ s => 'event: changes\ndata: ' + JSON.stringify(s) + '\n\n';
  const layoutExternalEvent = /** @param {any} s */ s => 'event: layout-external-change\ndata: ' + JSON.stringify(s) + '\n\n';
  const askUserEvent = /** @param {any} s */ s => 'event: ask-user\ndata: ' + JSON.stringify(s) + '\n\n';
  const threadStreamEvent = /** @param {any} s */ s => 'event: thread-stream\ndata: ' + JSON.stringify(s) + '\n\n';
  const requirementBoardEvent = /** @param {any} s */ s => 'event: requirement-board\ndata: ' + JSON.stringify(s) + '\n\n';
  const componentLibrary = createComponentLibraryEventBridge({ descDir, profileDir, resolveProfileDir, miyooHomeDir, isPublicReview, broadcast: /** @param {string} m */ m => broadcast(m) });

  const presence = createPresenceHub(/** @param {any} state */ state => broadcast(presenceEvent(state), { coalesceKey: 'presence' }));
  const askUser = createAskUserHub(/** @type {any} */ ({ broadcast: /** @param {any} state */ state => broadcast(askUserEvent(state)) }));
  const agents = createAgentRegistry(
    () => broadcast(agentsEvent(sessionsBridge ? sessionsBridge.snapshot() : agents.snapshot())),
    /** @type {any} */ ({
      expectedProjectId: projectId,
      onRemove: /** @param {string} id */ id => (sessionsBridge ? sessionsBridge.handleAgentRemoved(id) : presence.removeIfPresent(id)),
      onHeartbeat: /** @param {{ agentId: string, sessionId?: string }} payload */ ({ agentId, sessionId }) => sessionsBridge?.handleAgentHeartbeat?.(agentId, sessionId),
      resolveSessionTitle,
      resolveSessionTitles,
      hasActiveClients: () => sseHub.size() > 0,
    }),
  );
  const hasActiveAgent = () => (presence.snapshot()?.agents?.length ?? 0) > 0 || (agents.snapshot()?.agents?.length ?? 0) > 0;
  const layoutGuard = isPublicReview
    ? createDisabledLayoutGuard()
    : createLayoutGuard(/** @type {any} */ ({
        descDir,
        profileDir: layoutJournalDir ?? profileDir,
        extraProfileDirs: extraLayoutJournalDirs,
        hasActiveAgent,
        onChange: /** @param {any} state */ state => broadcast(layoutExternalEvent(state)),
      }));

  /** @type {any} */
  let stateEngine = null;
  /** @param {any} info */
  const notifyChangesUpdated = info => {
    if (!stateEngine) return null;
    if (info && typeof info === 'object' && typeof info.doc === 'string') {
      const entry = stateEngine.notifyMutation({ doc: info.doc, etag: info.etag, patch: info.patch ?? null });
      if (info.checkAnnotations) void stateEngine.checkNow(['annotations'], { source: 'mutation' });
      return entry;
    }
    void stateEngine.checkNow(['changes', 'canvas', 'layout', 'annotations', 'profile', 'mocks', 'agentSessions'], { source: 'mutation' });
    return null;
  };

  sessionsBridge = createProjectAgentSessionsBridge({
    projectDir, descDir, profileDir, projectId,
    agentRegistry: agents, hostAdapter, directManager, presenceHub: presence, layoutGuard,
    hasActiveClients: () => sseHub.size() > 0,
    notifyChangesUpdated,
    broadcastAgents: /** @param {any} state */ state => broadcast(agentsEvent(state)),
  });

  stateEngine = createProjectStateEngine({
    descDir, profileDir, resolveProfileDir, writableDocs: writable, isPublicReview,
    ...buildStateRevPersistenceOptions({ isPublicReview, descDir, projectDir, profileDir, layoutJournalDir, resolveProfileDir }),
    /** @param {any} event */
    onEvent(event) {
      if (event.doc === 'changes') { if (!isPublicReview) broadcast(changesEvent({ etag: event.etag, rev: event.rev, delta: event.delta })); return; }
      if (event.doc === 'frame') { broadcastFrameStateEvent(broadcast, isPublicReview, event); return; }
      if (event.doc === 'requirementBoard' || event.doc === 'metricsSnapshots') { broadcast(requirementBoardEvent({ kind: event.doc === 'metricsSnapshots' ? 'metrics' : 'board', updatedAt: new Date().toISOString() })); return; }
      if (event.doc === 'agentSessions') {
        if (!isPublicReview) {
          if (event.source === 'fs-watch') void disposeQuietly(sessionsBridge.reloadDoc().then(() => broadcast(agentsEvent(sessionsBridge.snapshot()))));
          else broadcast(agentsEvent(sessionsBridge.snapshot()));
        }
        return;
      }
      broadcast('data: ' + JSON.stringify(event.ssePayload) + '\n\n');
      if (!isPublicReview && event.source === 'fs-watch' && sseHub.size() > 0 && (event.doc === 'layout' || event.doc === 'canvas')) {
        void disposeQuietly(layoutGuard.observe(event.etags.layout, event.etags.canvas));
      }
    },
  });

  const previews = createPreviewHub(state => broadcast(previewsEvent(state)));
  /** @type {Set<string>} */
  const oversized = new Set();
  const oversizedSnapshot = () => ({ oversizedServices: [...oversized] });

  return {
    presence, askUser, agents, sessionsBridge, previews, layoutGuard, stateEngine,
    async prime() {
      await Promise.all([stateEngine.prime(), isPublicReview ? Promise.resolve() : layoutGuard.prime(), componentLibrary.prime()]);
    },
    oversizedServices: () => [...oversized],
    /** @param {any} payload */
    notifyMutation: payload => stateEngine.notifyMutation(payload),
    withInternalWrite: stateEngine.withInternalWrite, notifyChangesUpdated,
    getDeltaSince: (/** @type {number} */ sinceRev) => stateEngine.getDeltaSince(sinceRev), getRev: () => stateEngine.getRev(),
    /** @param {any} payload */
    emitThreadStream(payload) {
      if (!payload || typeof payload !== 'object' || isPublicReview) return;
      const { sessionId: _omit, ...pub } = payload;
      const turnKey = typeof pub.turnId === 'string' && pub.turnId.trim() ? `thread-stream:${pub.turnId.trim()}` : null;
      broadcast(threadStreamEvent(pub), turnKey ? { coalesceKey: turnKey } : null);
    },
    /** @param {any} payload */
    emitRequirementBoard(payload) {
      if (!payload || typeof payload !== 'object') return;
      broadcast(requirementBoardEvent({
        kind: payload.kind === 'metrics' ? 'metrics' : 'board',
        updatedAt: typeof payload.updatedAt === 'string' ? payload.updatedAt : new Date().toISOString(),
        ...(typeof payload.snapshotId === 'string' ? { snapshotId: payload.snapshotId } : {}),
      }));
    },
    emitFigmaImportProgress: createFigmaProgressEmitter(broadcast, isPublicReview),
    emitOpLog: (/** @type {Record<string, unknown>} */ payload) => { if (payload && typeof payload === 'object' && !isPublicReview) broadcast(formatNamedSse('op-log', payload)); },
    emitComponentLibrary: (/** @type {any} */ payload) => componentLibrary.emit(payload),
    /** @param {string[]} files */
    rebindComponentLibraryWatchers: files => componentLibrary.rebind(files),
    getComponentLibraryFrameOrigins: () => componentLibrary.getFrameOrigins(),
    /** @param {string} baseSources */
    buildFrameSources: baseSources => componentLibrary.buildFrameSources(baseSources),
    /** @param {string} serviceId */
    markOversized(serviceId) {
      if (!serviceId || oversized.has(serviceId)) return;
      oversized.add(serviceId);
      broadcast(safeAreaEvent(oversizedSnapshot()));
    },
    clientCount: () => sseHub.size(),
    disconnectClients: () => sseHub.disconnectAll(false),
    /** @param {any} response */
    connect(response) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      /** @type {Array<string | [string, { coalesceKey?: string | null }]>} */
      const initialFrames = ['data: ' + JSON.stringify(stateEngine.getSsePayload()) + '\n\n'];
      if (!isPublicReview) {
        initialFrames.push(
          [presenceEvent(presence.snapshot()), { coalesceKey: 'presence' }],
          agentsEvent(sessionsBridge.snapshot()),
          previewsEvent(previews.snapshot()),
          layoutExternalEvent(layoutGuard.snapshot()),
          askUserEvent({ type: 'snapshot', pending: askUser.listPending() }),
        );
      }
      initialFrames.push(safeAreaEvent(oversizedSnapshot()));
      sseHub.register(response, initialFrames);
      if (!isPublicReview) sessionsBridge.noteClientActivity?.();
    },
    close() {
      componentLibrary.close();
      stateEngine.dispose();
      sessionsBridge.close();
      askUser.close();
      presence.close();
      agents.close();
      previews.close();
      sseHub.disconnectAll(false);
    },
  };
}
