import { handleAgentsBotsRoute } from './agents-bots-api.mjs';
import { handleAssetsRoute, serveAsset } from './assets.mjs';
import { boardSnapshot } from './board-snapshots.mjs';
import { handleChangesRequest } from './changes.mjs';
import { handleConnectProxyRequest, matchConnectProxyRoute } from './connect-proxy.mjs';
import { editDocument } from './edits.mjs';
import { handleLayoutGuardRoute } from './layout-guard.mjs';
import { handleMcpFastpath } from './mcp-fastpath.mjs';
import { createMockGateway } from './mock-gateway.mjs';
import { createNativeLiveSessionManager } from './native-live-session.mjs';
import { createNativeSurfaceRegistry } from './native-surfaces.mjs';
import { handleOpenExternal } from './open-external.mjs';
import { announceWrite, handlePresence, validAgentId } from './presence.mjs';
import { handlePreviews } from './previews.mjs';
import { frameSources } from './proxy.mjs';
import { buildAuthStateConnectSrc } from './proxy-auth-state.mjs';
import { enforcePublicProjectAccess } from './public-auth.mjs';
import { buildCanvasApiResponse, sanitizePublicEditResponseBody } from './public-review-guard.mjs';
import { handlePublicSyncAnnotations } from './public-sync.mjs';
import { handleScenariosRequest, matchScenariosRoute } from './scenarios-api.mjs';
import { redactOutboundPayload, verifySameOriginAndPageToken } from './security-gateway.mjs';
import { handleSurfaceProjectRoutes } from './server-surfaces-routes.mjs';
import { shouldIssuePageToken } from './snapshot-image.mjs';
import { appendOpLog } from './sqlite-ledger.mjs';
import {
  handleV14ProjectRoute,
  readJsonBodyLimited as readJsonBody,
  readOptionalJsonFile as readOptionalJson,
} from './v14-routes.mjs';
import { RUNTIME_VERSION } from './version.mjs';
import { createVoiceLocalAsrService, handleVoiceStreamRequest } from './voice-local-asr.mjs';
import { createLocalPolishManager, handleVoicePolishRequest } from './voice-local-polish.mjs';
import { getServerVoiceRuntimeInfo } from './voice-summarize.mjs';

const surfaceServicesByRt = new WeakMap();

function getOrCreateSurfaceServices(rt, sharedNativeLive = null) {
  let services = surfaceServicesByRt.get(rt);
  if (!services) {
    services = {
      nativeSurfaces: createNativeSurfaceRegistry(),
      nativeLive: sharedNativeLive,
      mockGateway: createMockGateway(),
    };
    surfaceServicesByRt.set(rt, services);
  }
  return services;
}

export function createProjectRequestHandler({
  network,
  cloudConfig,
  rateLimiter,
  capturedMiyooHome,
  serverInstanceId,
  controlToken,
  validControlToken,
  hostAdapter,
  directManager,
  voiceSummarizer,
  browserSttManager,
  frames,
  wsRegistry,
  runtimes,
  getOrLoadRuntime,
  resolveEffectiveProfileDir,
  getBoundNetwork,
  getHost,
  getServerPort,
  serveHtml,
  send,
  json,
  types,
  options,
}) {
  const sharedNativeLive = network?.isPublicReview ? null : createNativeLiveSessionManager();
  let localAsrService = null;
  let localPolishManager = null;
  const getLocalAsrService = () => (localAsrService ??= createVoiceLocalAsrService({
    miyooHomeDir: capturedMiyooHome,
    ...options.voiceLocalAsrOptions,
  }));
  const getLocalPolishManager = () => (localPolishManager ??= createLocalPolishManager({
    miyooHomeDir: capturedMiyooHome,
    ...options.voiceLocalPolishOptions,
  }));
  const handleProjectRequest = async function handleProjectRequest(request, response, meta, subpath, rawSearch = '') {
    const boundNetwork = getBoundNetwork();
    const origin = boundNetwork.origin;
    let publicSession = null, releaseSse = null;
    if (network.isPublicReview) {
      const auth = await enforcePublicProjectAccess({
        request,
        response,
        slug: meta.slug,
        title: meta.title,
        subpath,
        rawSearch,
        projectConfig: cloudConfig.projects.get(meta.slug) ?? null,
        globalSecret: cloudConfig.sessionSecret,
        cookieDomain: network.baseDomain,
        syncToken: cloudConfig.syncToken,
        origin,
        secure: network.publicProtocol === 'https',
        rateLimiter,
        send,
        json,
        onLogout: key => {
          runtimes.get(meta.slug)?.identityStore?.evictVisitor?.(key);
          wsRegistry.disconnectVisitor(meta.slug, key);
        },
      });
      if (auth.handled) return;
      if (auth.unauthenticatedShell) return await serveHtml(response, { pageToken: null, sources: "'none'" });
      publicSession = auth.session;
      releaseSse = auth.releaseSse ?? null;
    }

    const rt = await getOrLoadRuntime(meta);
    rt.lastActivity = Date.now();
    if (network.isPublicReview && subpath === '/api/sync/annotations') {
      return await handlePublicSyncAnnotations(request, response, {
        rt,
        projectDir: meta.projectDir,
        descDir: rt.descDir,
        profileDir: resolveEffectiveProfileDir(meta),
        maxAnnotationItems: options.maxAnnotationItems,
        maxAnnotationBytes: options.maxAnnotationBytes,
        json,
      });
    }
    const projectBase = '/' + meta.slug + '/';

    if (subpath === '/api/frame-context') {
      return send(response, frames.bind(request, origin));
    }
    if (subpath === '/api/status') {
      if (request.method !== 'GET') return send(response, 405, '请求方法不受支持', { Allow: 'GET' });
      const originErr = verifySameOriginAndPageToken(request, origin, {
        allowFetchSiteNone: true,
        crossSiteMessage: '禁止跨站访问状态接口',
      });
      if (originErr) return json(response, originErr.status, originErr.body);
      const data = await rt.load().catch(error => ({
        diagnostics: [{ level: 'error', path: '/', code: 'LOAD_ERROR', message: redactOutboundPayload(error.message) }],
      }));
      return json(response, 200, {
        ok: true,
        version: RUNTIME_VERSION,
        pid: process.pid,
        port: getServerPort(),
        origin,
        slug: meta.slug,
        projectDir: meta.projectDir,
        profileDir: resolveEffectiveProfileDir(meta) ?? null,
        projectId: meta.projectId,
        boardCount: data.canvas?.scenes?.length ?? 0,
        services: data.routing?.summary?.services ?? [],
        diagnostics: redactOutboundPayload(data.diagnostics ?? []),
        frameHandshake: frames.stats(),
      });
    }
    if (subpath === '/api/board-snapshot') {
      const { status, body, headers } = await boardSnapshot(request, new URL(request.url, origin), origin, rt.load, rt.snapshots, { slug: meta.slug });
      return send(response, status, body, headers);
    }
    const reloadEpochMatch = /^\/api\/boards\/([^/]+)\/reload-epoch$/.exec(subpath);
    if (reloadEpochMatch) {
      return await rt.reloadEpochs.handleRoute(request, response, {
        boardId: reloadEpochMatch[1],
        origin,
        isPublicReview: network.isPublicReview,
        verifyPageToken: rt.verifyPageToken,
        load: rt.load,
        send,
        json,
      });
    }
    if (subpath === '/api/snapshot-image' || subpath === '/api/snapshot-asset') {
      const { status, body, headers } = await (subpath === '/api/snapshot-image' ? rt.snapshotImages : rt.snapshotAssets).handle(
        request,
        origin,
        rt.load,
        { slug: meta.slug, verifyPageToken: rt.verifyPageToken, response },
      );
      return send(response, status, body, headers);
    }
    if (subpath === '/api/open-external') {
      const { status, body, headers } = await handleOpenExternal(request, origin, { basePath: projectBase });
      return json(response, status, body, headers);
    }
    if (subpath === '/api/annotations/media') {
      return await rt.media.handle(request, response, origin, { verifyPageToken: rt.verifyPageToken, requirePageToken: network.isPublicReview });
    }
    if (subpath === '/api/voice/summarize') {
      return await voiceSummarizer.handle(request, response, {
        origin,
        verifyPageToken: rt.verifyPageToken,
        isPublicReview: network.isPublicReview,
        selfPort: getServerPort(),
      });
    }
    if (subpath === '/api/voice/stt-browser' || subpath.startsWith('/api/voice/stt-browser/')) {
      return await browserSttManager.handle(request, response, subpath, {
        origin,
        verifyPageToken: rt.verifyPageToken,
        isPublicReview: network.isPublicReview,
      });
    }
    if (subpath === '/api/voice/stream' || subpath.startsWith('/api/voice/stream/')) {
      if (network.isPublicReview) {
        return json(response, 403, { code: 'PUBLIC_ROUTE_FORBIDDEN', message: '公网评审模式禁止访问本地流式语音接口' });
      }
      return await handleVoiceStreamRequest(request, response, {
        origin,
        subpath,
        verifyPageToken: rt.verifyPageToken,
        isPublicReview: network.isPublicReview,
        miyooHomeDir: capturedMiyooHome,
        service: getLocalAsrService(),
      });
    }
    if (subpath === '/api/voice/polish' || subpath.startsWith('/api/voice/polish/')) {
      if (network.isPublicReview) {
        return json(response, 403, { code: 'PUBLIC_ROUTE_FORBIDDEN', message: '公网评审模式禁止访问本地顺句接口' });
      }
      return await handleVoicePolishRequest(request, response, {
        origin,
        subpath,
        verifyPageToken: rt.verifyPageToken,
        isPublicReview: network.isPublicReview,
        manager: getLocalPolishManager(),
      });
    }
    if (subpath === '/api/assets' || subpath === '/api/assets/cleanup') {
      const { status, body, headers } = await handleAssetsRoute(request, subpath, {
        projectDir: meta.projectDir,
        descDir: rt.descDir,
        origin,
        load: rt.load,
        readJson: readJsonBody,
      });
      return json(response, status, body, headers);
    }
    if (subpath === '/api/presence' || subpath.startsWith('/api/presence/')) {
      const leaseToken = request.headers['x-miyoo-agent-token'];
      const tokenAgent = leaseToken !== undefined ? rt.events.agents.getByLeaseToken(leaseToken) : null;
      if (leaseToken !== undefined && !tokenAgent) {
        return json(response, 403, { message: 'Agent 租约令牌缺失或无效' });
      }
      const { status, body, headers } = await handlePresence(rt.events.presence, request, subpath, origin, {
        overrideAgentId: tokenAgent?.agentId ?? null,
        defaultName: tokenAgent?.name ?? null,
        defaultColor: tokenAgent?.color ?? null,
        defaultAgentType: tokenAgent?.agentType ?? null,
        isProtectedAgentId: id => Boolean(rt.events.agents.getRoutingCandidate(id)),
      });
      if (status === 200 && request.method === 'POST' && body?.agent?.agentId) {
        rt.events.agents.recordActivity(body.agent.agentId, {
          boardId: body.agent.boardId ?? null,
          sceneId: body.agent.sceneId ?? null,
        });
      }
      return json(response, status, body, headers);
    }
    if (subpath === '/api/agents/bots' || subpath === '/api/agents/bots/select' || subpath === '/api/agents/bots/avatar') {
      const botsRes = await handleAgentsBotsRoute(request, subpath, origin, {
        projectDir: meta.projectDir,
        profileDir: resolveEffectiveProfileDir(meta),
        projectId: meta.projectId,
        hostAdapter,
        isPublicReview: network.isPublicReview,
        verifyPageToken: rt.verifyPageToken,
      });
      if (botsRes) {
        return botsRes.raw
          ? send(response, botsRes.status, botsRes.body, botsRes.headers)
          : json(response, botsRes.status, botsRes.body, botsRes.headers);
      }
    }
    if (subpath === '/api/agents' || subpath.startsWith('/api/agents/')) {
      const { status, body, headers } = await rt.events.sessionsBridge.handleAgentsRoute(request, subpath, origin, {
        verifyPageToken: rt.verifyPageToken,
        readOptionalJson,
      });
      return json(response, status, body, headers);
    }
    if (subpath === '/api/previews' || subpath.startsWith('/api/previews/')) {
      const { status, body, headers } = await handlePreviews(rt.events.previews, request, subpath, {
        origin,
        host: getHost(),
        load: rt.load,
      });
      return json(response, status, body, headers);
    }
    if (subpath === '/api/changes' || subpath.startsWith('/api/changes/')) {
      const presenceById = new Map(rt.events.presence.snapshot().agents.map(agent => [agent.agentId, agent]));
      await rt.events.sessionsBridge.reloadDoc().catch(() => {});
      const connectedAgents = rt.events.sessionsBridge.listRoutingCandidates().map(entry => {
        const live = presenceById.get(entry.agentId);
        return {
          ...entry,
          working: Boolean(live && live.action !== 'idle'),
          workingBoardId: live?.boardId ?? null,
          workingSceneId: live?.sceneId ?? null,
        };
      });
      const { status, body, headers } = await handleChangesRequest(request, {
        pathname: subpath,
        origin,
        projectDir: meta.projectDir,
        profileDir: resolveEffectiveProfileDir(meta),
        hostAdapter,
        directManager,
        serverInstanceId,
        verifyPageToken: rt.verifyPageToken,
        onMutated: rt.events.notifyChangesUpdated,
        onDirectSettled: ({ sessionId } = {}) => rt.events.sessionsBridge.clearLaunching(sessionId),
        hasActiveSseClients: () => rt.events.clientCount() > 0,
        onObserverUpdate: rt.events.emitThreadStream,
        onSessionReplaced: () => rt.events.sessionsBridge?.reloadDoc?.().catch(() => {}),
        media: rt.media,
        connectedAgents,
        presenceHub: rt.events.presence,
        askUserHub: rt.events.askUser,
        miyooHomeDir: capturedMiyooHome,
      });
      return json(response, status, body, headers);
    }
    if (matchConnectProxyRoute(subpath)) {
      const result = await handleConnectProxyRequest(request, {
        subpath,
        origin,
        meta,
        profileDir: resolveEffectiveProfileDir(meta),
        miyooHomeDir: capturedMiyooHome,
        verifyPageToken: rt.verifyPageToken,
        loadRuntime: rt.load,
        onMutated: rt.events.notifyChangesUpdated,
      });
      if (result) return json(response, result.status, result.body, result.headers);
    }
    if (matchScenariosRoute(subpath)) {
      const result = await handleScenariosRequest(request, {
        subpath,
        origin,
        meta,
        descDir: rt.descDir,
        profileDir: resolveEffectiveProfileDir(meta),
        miyooHomeDir: capturedMiyooHome,
        identityStore: rt.identityStore,
        traffic: rt.traffic,
        verifyPageToken: rt.verifyPageToken,
        readJson: readJsonBody,
        load: rt.load,
        onMutated: rt.events.notifyChangesUpdated,
      });
      if (result) return json(response, result.status, result.body, result.headers);
    }
    const v14Result = await handleV14ProjectRoute(request, subpath, {
      origin,
      meta,
      rt,
      profileDir: resolveEffectiveProfileDir(meta),
      isPublicReview: network.isPublicReview,
      readJsonBody,
      verifyControlToken: token => validControlToken(token, controlToken),
    });
    if (v14Result) return json(response, v14Result.status, v14Result.body, v14Result.headers);

    const surfaceServices = getOrCreateSurfaceServices(rt, sharedNativeLive);
    const surfaceResult = await handleSurfaceProjectRoutes(request, subpath, {
      origin,
      meta,
      rt,
      profileDir: resolveEffectiveProfileDir(meta),
      isPublicReview: network.isPublicReview,
      readJsonBody,
      verifyControlToken: token => validControlToken(token, controlToken),
      verifyAgentToken: token => Boolean(typeof token === 'string' && token && rt.events.agents.getByLeaseToken(token)),
      nativeSurfaces: surfaceServices.nativeSurfaces,
      nativeLive: surfaceServices.nativeLive,
      mockGateway: surfaceServices.mockGateway,
    });
    if (surfaceResult) {
      if (typeof surfaceResult.stream === 'function') {
        return await surfaceResult.stream(response, request);
      }
      return surfaceResult.raw
        ? send(response, surfaceResult.status, surfaceResult.body, surfaceResult.headers)
        : json(response, surfaceResult.status, surfaceResult.body, surfaceResult.headers);
    }

    const layoutGuardResult = await handleLayoutGuardRoute(request, {
      subpath,
      origin,
      layoutGuard: rt.events.layoutGuard,
      onRestored: rt.events.notifyChangesUpdated,
    });
    if (layoutGuardResult) return json(response, layoutGuardResult.status, layoutGuardResult.body, layoutGuardResult.headers);

    if (subpath === '/api/mcp-fastpath') {
      const fastpathResult = await handleMcpFastpath(request, {
        origin,
        meta,
        rt,
        profileDir: resolveEffectiveProfileDir(meta),
        isPublicReview: network.isPublicReview,
        readJsonBody,
        verifyControlToken: token => validControlToken(token, controlToken),
        verifyAgentToken: token => rt.events.agents.getByLeaseToken(token),
      });
      return json(response, fastpathResult.status, fastpathResult.body, fastpathResult.headers);
    }

    if (!['GET', 'PATCH'].includes(request.method)) return send(response, 405, '请求方法不受支持', { Allow: 'GET, PATCH' });
    if (request.method === 'PATCH') {
      const leaseToken = request.headers['x-miyoo-agent-token'];
      const tokenAgent = leaseToken !== undefined ? rt.events.agents.getByLeaseToken(leaseToken) : null;
      if (leaseToken !== undefined && !tokenAgent) {
        return json(response, 403, { message: 'Agent 租约令牌缺失或无效' });
      }
      const name = /^\/api\/(canvas|layout|annotations)$/.exec(subpath)?.[1];
      const effectiveProfile = resolveEffectiveProfileDir(meta);
      const { status, body, targets, changesMutated, appliedPatch } = await editDocument(request, {
        projectDir: meta.projectDir,
        profileDir: effectiveProfile,
        descDir: rt.descDir,
        name,
        origin,
        media: rt.media,
        verifyPageToken: rt.verifyPageToken,
        requirePageToken: network.isPublicReview,
        publicActor: network.isPublicReview && publicSession ? { viewerAuthorId: publicSession.viewerAuthorId } : null,
        skipChangesSync: network.isPublicReview,
        maxAnnotationItems: options.maxAnnotationItems,
        maxAnnotationBytes: options.maxAnnotationBytes,
      });
      const headerAgentId = request.headers['x-miyoo-agent'];
      const registeredConflict = !tokenAgent && validAgentId(headerAgentId) && Boolean(rt.events.agents.getRoutingCandidate(headerAgentId));
      const effectiveAgentId = tokenAgent?.agentId ?? (!registeredConflict && validAgentId(headerAgentId) ? headerAgentId : null);
      if (status === 200 && body?.etag) {
        rt.events.layoutGuard.recordKnownPatch(name, body.etag, body.data);
        const mutation = rt.events.notifyMutation({
          doc: name,
          etag: body.etag,
          patch: appliedPatch ?? null,
        });
        if (!network.isPublicReview && effectiveProfile) {
          const actorKind = (tokenAgent || effectiveAgentId || request.headers['x-miyoo-mcp'] !== undefined) ? 'agent' : 'human';
          try {
            appendOpLog({
              projectDir: meta.projectDir,
              profileDir: effectiveProfile,
              actorKind,
              actorId: effectiveAgentId ?? 'local-owner',
              rev: mutation?.rev ?? null,
              doc: name,
              opType: typeof appliedPatch?.op === 'string' ? appliedPatch.op : 'patch',
              sceneId: targets?.[0] ?? null,
              command: { doc: name, etag: body.etag, patch: appliedPatch ?? null },
            });
          } catch { /* op_log 写入异常不阻断主写路径 */ }
        }
      }
      if (targets?.length && effectiveAgentId) {
        const boards = name === 'layout' ? (await rt.load().catch(() => null))?.canvas?.scenes : body.data.scenes;
        const boardId = targets.find(id => boards?.some(board => board.id === id));
        announceWrite(rt.events.presence, request.headers, boardId, tokenAgent);
        if (boardId) rt.events.agents.recordActivity(effectiveAgentId, { boardId });
      }
      if (changesMutated) {
        rt.events.notifyChangesUpdated?.({ doc: 'changes' });
      }
      const responseBody = network.isPublicReview && body
        ? sanitizePublicEditResponseBody(body, { knownDirs: [meta.projectDir, effectiveProfile].filter(Boolean) })
        : body;
      return json(response, status, responseBody, status === 413 ? { Connection: 'close' } : undefined);
    }
    if (subpath === '/api/canvas') {
      const { routing, ...data } = await rt.load();
      await rt.events.layoutGuard.observe(data.etags?.layout ?? null, data.etags?.canvas ?? null);
      const payload = buildCanvasApiResponse({
        data,
        routing,
        meta,
        oversizedServices: rt.events.oversizedServices(),
        maxMediaBytes: rt.media.maxVideoBytes,
        voiceRuntime: getServerVoiceRuntimeInfo({
          env: options.voiceSummarizerOptions?.env ?? process.env,
          miyooHomeDir: options.voiceSummarizerOptions?.miyooHomeDir ?? capturedMiyooHome,
          serverMode: network.isPublicReview ? 'public-review' : 'local',
          detectLocalCli: options.voiceSummarizerOptions?.detectLocalCli,
        }),
        browserStt: browserSttManager.getCanvasSummary({ isPublicReview: network.isPublicReview }),
        layoutExternalChange: rt.events.layoutGuard.snapshot(),
        isPublicReview: network.isPublicReview,
        session: publicSession,
        sessionSecret: network.isPublicReview ? cloudConfig.sessionSecret : null,
      });
      return json(response, data.canvas ? 200 : 422, payload);
    }
    if (subpath === '/api/events') {
      if (releaseSse) response.once('close', releaseSse);
      return rt.events.connect(response);
    }
    if (subpath.startsWith('/assets/')) return await serveAsset(response, rt.descDir, subpath.slice(8).split('/'), { send, types });
    if (subpath === '/') {
      const { routing, ...data } = await rt.load();
      const baseSources = routing ? frameSources(data, routing) : "'none'";
      const sources = boundNetwork.buildFrameSrcCsp(baseSources, meta.slug);
      const pageToken = shouldIssuePageToken(request) ? rt.issuePageToken() : null;
      return await serveHtml(response, { pageToken, sources, connectSources: routing ? buildAuthStateConnectSrc(routing) : null });
    }
    return send(response, 404, '路径不存在');
  };
  handleProjectRequest.dispose = () => {
    sharedNativeLive?.dispose?.();
    void localAsrService?.dispose?.();
    localPolishManager?.dispose?.();
  };
  return handleProjectRequest;
}
