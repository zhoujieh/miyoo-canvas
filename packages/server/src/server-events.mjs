// @ts-check
import { disposeQuietly } from '@miyoo/schema/errors';
import { createAgentRegistry } from './agents.mjs';
import { createProjectAgentSessionsBridge } from './agent-sessions-api.mjs';
import { createAskUserHub } from './ask-user.mjs';
import { createComponentLibraryEventBridge } from './component-library-api.mjs';
import { writable } from './edits.mjs';
import { createLayoutGuard } from './layout-guard.mjs';
import { createPresenceHub } from './presence.mjs';
import { createPreviewHub } from './previews.mjs';
import { createDisabledLayoutGuard } from './public-review-guard.mjs';
import { createProjectStateEngine } from './runtime-state-engine.mjs';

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
} = {}) {
  /** @type {Set<any>} */
  const clients = new Set();
  /** @param {string} message */
  const broadcast = message => {
    for (const client of clients) {
      if (!client.write(message)) client.destroy();
    }
  };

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
  const componentLibrary = createComponentLibraryEventBridge({ descDir, profileDir, resolveProfileDir, miyooHomeDir, isPublicReview, broadcast });

  const presence = createPresenceHub(/** @param {any} state */ state => broadcast(presenceEvent(state)));
  const askUser = createAskUserHub(/** @type {any} */ ({ broadcast: /** @param {any} state */ state => broadcast(askUserEvent(state)) }));
  /** @type {any} */
  let sessionsBridge = null;
  const agents = createAgentRegistry(
    () => broadcast(agentsEvent(sessionsBridge ? sessionsBridge.snapshot() : agents.snapshot())),
    /** @type {any} */ ({
      expectedProjectId: projectId,
      onRemove: /** @param {string} id */ id => (sessionsBridge ? sessionsBridge.handleAgentRemoved(id) : presence.removeIfPresent(id)),
      onHeartbeat: /** @param {{ agentId: string, sessionId?: string }} payload */ ({ agentId, sessionId }) => sessionsBridge?.handleAgentHeartbeat?.(agentId, sessionId),
      resolveSessionTitle,
      resolveSessionTitles,
      hasActiveClients: () => clients.size > 0,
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
      const entry = stateEngine.notifyMutation({
        doc: info.doc,
        etag: info.etag,
        patch: info.patch ?? null,
      });
      if (info.checkAnnotations) {
        void stateEngine.checkNow(['annotations'], { source: 'mutation' });
      }
      return entry;
    }
    void stateEngine.checkNow(
      ['changes', 'canvas', 'layout', 'annotations', 'profile', 'mocks', 'agentSessions'],
      { source: 'mutation' },
    );
    return null;
  };

  sessionsBridge = createProjectAgentSessionsBridge({
    projectDir,
    descDir,
    profileDir,
    projectId,
    agentRegistry: agents,
    hostAdapter,
    directManager,
    presenceHub: presence,
    layoutGuard,
    hasActiveClients: () => clients.size > 0,
    notifyChangesUpdated,
    broadcastAgents: /** @param {any} state */ state => broadcast(agentsEvent(state)),
  });

  stateEngine = createProjectStateEngine({
    descDir,
    profileDir,
    resolveProfileDir,
    writableDocs: writable,
    isPublicReview,
    /** @param {any} event */
    onEvent(event) {
      if (event.doc === 'changes') {
        if (!isPublicReview) {
          broadcast(changesEvent({ etag: event.etag, rev: event.rev, delta: event.delta }));
        }
        return;
      }
      if (event.doc === 'agentSessions') {
        if (!isPublicReview) {
          if (event.source === 'fs-watch') {
            void disposeQuietly(
              sessionsBridge.reloadDoc().then(() => broadcast(agentsEvent(sessionsBridge.snapshot()))),
            );
          } else {
            broadcast(agentsEvent(sessionsBridge.snapshot()));
          }
        }
        return;
      }
      broadcast('data: ' + JSON.stringify(event.ssePayload) + '\n\n');
      if (!isPublicReview && event.source === 'fs-watch' && clients.size > 0 && (event.doc === 'layout' || event.doc === 'canvas')) {
        void disposeQuietly(layoutGuard.observe(event.etags.layout, event.etags.canvas));
      }
    },
  });

  const previews = createPreviewHub(state => broadcast(previewsEvent(state)));
  /** @type {Set<string>} */
  const oversized = new Set();
  const oversizedSnapshot = () => ({ oversizedServices: [...oversized] });

  return {
    presence,
    askUser,
    agents,
    sessionsBridge,
    previews,
    layoutGuard,
    stateEngine,
    async prime() {
      await Promise.all([stateEngine.prime(), isPublicReview ? Promise.resolve() : layoutGuard.prime(), componentLibrary.prime()]);
    },
    oversizedServices: () => [...oversized],
    /** @param {any} payload */
    notifyMutation: payload => stateEngine.notifyMutation(payload),
    notifyChangesUpdated,
    /** @param {number} sinceRev */
    getDeltaSince: sinceRev => stateEngine.getDeltaSince(sinceRev),
    getRev: () => stateEngine.getRev(),
    /** @param {any} payload */
    emitThreadStream(payload) {
      if (!payload || typeof payload !== 'object' || isPublicReview) return;
      const { sessionId: _omit, ...pub } = payload;
      broadcast(threadStreamEvent(pub));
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
    /** @param {any} payload */
    emitComponentLibrary: payload => componentLibrary.emit(payload),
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
    clientCount: () => clients.size,
    disconnectClients() {
      for (const client of clients) client.end();
      clients.clear();
    },
    /** @param {any} response */
    connect(response) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      response.write('data: ' + JSON.stringify(stateEngine.getSsePayload()) + '\n\n');
      if (!isPublicReview) {
        response.write(presenceEvent(presence.snapshot()));
        response.write(agentsEvent(sessionsBridge.snapshot()));
        response.write(previewsEvent(previews.snapshot()));
        response.write(layoutExternalEvent(layoutGuard.snapshot()));
        const pendingAsks = askUser.listPending();
        response.write(askUserEvent({ type: 'snapshot', pending: pendingAsks }));
      }
      response.write(safeAreaEvent(oversizedSnapshot()));
      clients.add(response);
      response.on('close', () => {
        clients.delete(response);
        if (!isPublicReview && clients.size === 0) sessionsBridge.noteClientActivity?.();
      });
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
      for (const client of clients) client.end();
    },
  };
}
