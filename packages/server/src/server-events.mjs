import { createAgentRegistry } from './agents.mjs';
import { createProjectAgentSessionsBridge } from './agent-sessions-api.mjs';
import { createAskUserHub } from './ask-user.mjs';
import { writable } from './edits.mjs';
import { createLayoutGuard } from './layout-guard.mjs';
import { createPresenceHub } from './presence.mjs';
import { createPreviewHub } from './previews.mjs';
import { createDisabledLayoutGuard } from './public-review-guard.mjs';
import { createProjectStateEngine } from './runtime-state-engine.mjs';

export function createProjectEvents(descDir, {
  projectDir = null,
  profileDir = null,
  resolveProfileDir = null,
  layoutJournalDir = null,
  extraLayoutJournalDirs = [],
  projectId = null,
  hostAdapter = null,
  directManager = null,
  resolveSessionTitle = null,
  resolveSessionTitles = null,
  isPublicReview = false,
} = {}) {
  const clients = new Set();
  const broadcast = message => {
    for (const client of clients) {
      if (!client.write(message)) client.destroy();
    }
  };

  const presenceEvent = state => 'event: presence\ndata: ' + JSON.stringify(state) + '\n\n';
  const agentsEvent = state => 'event: agents\ndata: ' + JSON.stringify(state) + '\n\n';
  const previewsEvent = state => 'event: previews\ndata: ' + JSON.stringify(state) + '\n\n';
  const safeAreaEvent = state => 'event: safe-area-status\ndata: ' + JSON.stringify(state) + '\n\n';
  const changesEvent = state => 'event: changes\ndata: ' + JSON.stringify(state) + '\n\n';
  const layoutExternalEvent = state => 'event: layout-external-change\ndata: ' + JSON.stringify(state) + '\n\n';
  const askUserEvent = state => 'event: ask-user\ndata: ' + JSON.stringify(state) + '\n\n';
  const threadStreamEvent = state => 'event: thread-stream\ndata: ' + JSON.stringify(state) + '\n\n';

  const presence = createPresenceHub(state => broadcast(presenceEvent(state)));
  const askUser = createAskUserHub({ broadcast: state => broadcast(askUserEvent(state)) });
  let sessionsBridge = null;
  const agents = createAgentRegistry(
    () => broadcast(agentsEvent(sessionsBridge ? sessionsBridge.snapshot() : agents.snapshot())),
    {
      expectedProjectId: projectId,
      onRemove: id => (sessionsBridge ? sessionsBridge.handleAgentRemoved(id) : presence.removeIfPresent(id)),
      onHeartbeat: ({ agentId, sessionId }) => sessionsBridge?.handleAgentHeartbeat?.(agentId, sessionId),
      resolveSessionTitle,
      resolveSessionTitles,
      hasActiveClients: () => clients.size > 0,
    },
  );
  const hasActiveAgent = () => (presence.snapshot()?.agents?.length ?? 0) > 0 || (agents.snapshot()?.agents?.length ?? 0) > 0;
  const layoutGuard = isPublicReview
    ? createDisabledLayoutGuard()
    : createLayoutGuard({
        descDir,
        profileDir: layoutJournalDir ?? profileDir,
        extraProfileDirs: extraLayoutJournalDirs,
        hasActiveAgent,
        onChange: state => broadcast(layoutExternalEvent(state)),
      });

  let stateEngine = null;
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
    broadcastAgents: state => broadcast(agentsEvent(state)),
  });

  stateEngine = createProjectStateEngine({
    descDir,
    profileDir,
    resolveProfileDir,
    writableDocs: writable,
    isPublicReview,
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
            void sessionsBridge.reloadDoc()
              .then(() => broadcast(agentsEvent(sessionsBridge.snapshot())))
              .catch(() => {});
          } else {
            broadcast(agentsEvent(sessionsBridge.snapshot()));
          }
        }
        return;
      }
      broadcast('data: ' + JSON.stringify(event.ssePayload) + '\n\n');
      if (!isPublicReview && event.source === 'fs-watch' && clients.size > 0 && (event.doc === 'layout' || event.doc === 'canvas')) {
        void layoutGuard.observe(event.etags.layout, event.etags.canvas).catch(() => {});
      }
    },
  });

  const previews = createPreviewHub(state => broadcast(previewsEvent(state)));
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
      await Promise.all([
        stateEngine.prime(),
        isPublicReview ? Promise.resolve() : layoutGuard.prime(),
      ]);
    },
    oversizedServices: () => [...oversized],
    notifyMutation: payload => stateEngine.notifyMutation(payload),
    notifyChangesUpdated,
    getDeltaSince: sinceRev => stateEngine.getDeltaSince(sinceRev),
    getRev: () => stateEngine.getRev(),
    emitThreadStream(payload) {
      if (!payload || typeof payload !== 'object' || isPublicReview) return;
      const { sessionId: _omit, ...pub } = payload;
      broadcast(threadStreamEvent(pub));
    },
    markOversized(serviceId) {
      if (!serviceId || oversized.has(serviceId)) return;
      oversized.add(serviceId);
      broadcast(safeAreaEvent(oversizedSnapshot()));
    },
    clientCount: () => clients.size,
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
