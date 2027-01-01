// @ts-check
/**
 * 项目内协作、Agent、多端 Surface、场景与运维子路由器处理器。
 */

import path from 'node:path';
import { handleAgentsBotsRoute } from '../agents-host/agents-bots-api.mjs';
import { handleChangesRequest } from '../changes/changes.mjs';
import { COMPONENT_LIBRARY_ROUTE_IDS, handleComponentLibraryRoute } from '../collab/component-library-api.mjs';
import { runWithComponentLibraryWriteContext } from '../collab/component-library-store.mjs';
import { handleConnectProxyRequest } from '../proxy-snapshot/connect-proxy.mjs';
import { handleServiceLoginConfigRequest } from '../proxy-snapshot/service-login-config.mjs';
import { handleLayoutGuardRoute } from '../storage/layout-guard.mjs';
import { handleMcpFastpath } from './mcp-fastpath.mjs';
import { normalizeOrcaSessionId } from '../agents-host/orca-workspace.mjs';
import { handlePresence } from '../collab/presence.mjs';
import { handlePreviews } from './previews.mjs';
import { profileDirFor } from './project-location.mjs';
import { ROUTE_PASS_THROUGH } from './project-routes-registry.mjs';
import { handleRequirementBoardRoute } from '../collab/requirement-board-api.mjs';
import { handleScenariosRequest, matchScenariosRoute } from '../proxy-snapshot/scenarios-api.mjs';
import { handleSurfaceProjectRoutes } from './server-surfaces-routes.mjs';
import {
  handleV14ProjectRoute,
  readJsonBodyLimited as readJsonBody,
  readOptionalJsonFile as readOptionalJson,
} from './v14-routes.mjs';

/**
 * @typedef {import('./project-routes-registry.mjs').ProjectRouteContext} ProjectRouteContext
 * @typedef {import('./project-routes-registry.mjs').ProjectRouteHandler} ProjectRouteHandler
 */

/** @param {ProjectRouteContext} ctx */
function buildLocalTokenVerifiers(ctx) {
  return {
    verifyPageToken: ctx.rt.verifyPageToken,
    verifyControlToken: (/** @type {string} */ token) => ctx.deps.security.validControlToken(token, ctx.deps.security.controlToken),
    verifyAgentToken: (/** @type {string} */ token) => ctx.rt.events.agents.getByLeaseToken(token),
  };
}

/** @param {any} rt */
function resolveRtInternalWrite(rt) {
  return rt?.events?.withInternalWrite ?? rt?.events?.stateEngine?.withInternalWrite ?? null;
}

/** @param {any} rt */
function buildRtOnMutated(rt) {
  return (/** @type {any} */ info) => {
    if (info && typeof info === 'object' && typeof info.doc === 'string') {
      const entry = rt.events.notifyMutation?.({
        doc: info.doc,
        etag: info.etag,
        stat: info.stat ?? null,
        patch: info.patch ?? null,
      });
      if (info.checkAnnotations) {
        if (info.annotationsEtag) {
          rt.events.notifyMutation?.({
            doc: 'annotations',
            etag: info.annotationsEtag,
            stat: info.annotationsStat ?? null,
            patch: info.patch ?? null,
          });
        } else {
          void rt.events.stateEngine?.checkNow?.(['annotations'], { source: 'mutation' });
        }
      }
      return entry;
    }
    return rt.events.notifyChangesUpdated?.(info);
  };
}

/**
 * 统一委托 `handleRequirementBoardRoute`。
 * @param {ProjectRouteContext} ctx
 */
async function handleRequirementBoard(ctx) {
  const { request, response, meta, rt, subpath, origin, deps } = ctx;
  /** @type {any} */
  const result = await handleRequirementBoardRoute(request, /** @type {any} */ ({
    subpath,
    origin,
    descDir: rt.descDir,
    isPublicReview: deps.network.isPublicReview,
    verifyPageToken: rt.verifyPageToken,
    verifyControlToken: (/** @type {any} */ token) => deps.security.validControlToken(token, deps.security.controlToken),
    verifyAgentToken: (/** @type {string} */ token) => rt.events.agents.getByLeaseToken(token),
    readJson: readJsonBody,
    knownDirs: [meta.projectDir, deps.runtime.resolveEffectiveProfileDir(meta)].filter(Boolean),
    onUpdated: (/** @type {any} */ payload) => rt.events.emitRequirementBoard?.(payload),
  }));
  if (!result) return ROUTE_PASS_THROUGH;
  return deps.http.json(response, result.status, result.body, result.headers);
}

/**
 * 统一委托 `handleComponentLibraryRoute`。
 * @param {ProjectRouteContext} ctx
 */
async function handleComponentLibrary(ctx) {
  const { request, response, meta, rt, subpath, rawSearch, origin, deps, shared } = ctx;
  const withInternalWrite = resolveRtInternalWrite(rt);
  const collabState = shared.getCollabProjectState(meta);
  /** @type {any} */
  const result = await runWithComponentLibraryWriteContext({ withInternalWrite }, () => handleComponentLibraryRoute(request, /** @type {any} */ ({
    subpath,
    rawSearch,
    origin,
    descDir: rt.descDir,
    profileDir: deps.runtime.resolveEffectiveProfileDir(meta),
    miyooHomeDir: deps.runtime.capturedMiyooHome,
    isPublicReview: deps.network.isPublicReview,
    verifyPageToken: rt.verifyPageToken,
    verifyControlToken: (/** @type {any} */ token) => deps.security.validControlToken(token, deps.security.controlToken),
    verifyAgentToken: (/** @type {string} */ token) => rt.events.agents.getByLeaseToken(token),
    readJson: readJsonBody,
    recommendations: collabState.componentRecommendations,
    knownDirs: [meta.projectDir, deps.runtime.resolveEffectiveProfileDir(meta)].filter(Boolean),
    onUpdated: (/** @type {any} */ payload) => rt.events.emitComponentLibrary?.(payload),
    onWatchTargetsChanged: (/** @type {string[]} */ files) => rt.events.rebindComponentLibraryWatchers?.(files),
  })));
  if (!result) return ROUTE_PASS_THROUGH;
  return result.raw
    ? deps.http.send(response, result.status, result.body, result.headers)
    : deps.http.json(response, result.status, result.body, result.headers);
}

/**
 * 统一委托 `handleV14ProjectRoute`。
 * @param {ProjectRouteContext} ctx
 */
async function handleV14(ctx) {
  const { request, response, meta, rt, subpath, origin, deps, shared } = ctx;
  const collabState = shared.getCollabProjectState(meta);
  /** @type {any} */
  const v14Result = await handleV14ProjectRoute(request, subpath, /** @type {any} */ ({
    origin,
    meta,
    rt,
    profileDir: deps.runtime.resolveEffectiveProfileDir(meta),
    miyooHomeDir: deps.runtime.capturedMiyooHome,
    isPublicReview: deps.network.isPublicReview,
    readJsonBody,
    verifyControlToken: (/** @type {any} */ token) => deps.security.validControlToken(token, deps.security.controlToken),
    capabilitiesResolver: collabState?.capabilitiesService
      ? (/** @type {any} */ req, /** @type {any} */ routeCtx) => collabState.capabilitiesService.handleRequest(req, routeCtx)
      : null,
    hostAdapter: deps.services.hostAdapter,
    directManager: deps.services.directManager,
  }));
  if (!v14Result) return ROUTE_PASS_THROUGH;
  return deps.http.json(response, v14Result.status, v14Result.body, v14Result.headers);
}

/**
 * 统一委托 `handleSurfaceProjectRoutes`。
 * @param {ProjectRouteContext} ctx
 */
async function handleSurfaces(ctx) {
  const { request, response, meta, rt, subpath, origin, deps, shared } = ctx;
  const surfaceState = shared.getSurfaceProjectState(meta);
  const surfaceResult = await handleSurfaceProjectRoutes(request, subpath, {
    origin,
    meta,
    rt,
    profileDir: deps.runtime.resolveEffectiveProfileDir(meta),
    isPublicReview: deps.network.isPublicReview,
    readJsonBody,
    verifyControlToken: (/** @type {any} */ token) => deps.security.validControlToken(token, deps.security.controlToken),
    verifyAgentToken: (/** @type {any} */ token) => Boolean(typeof token === 'string' && token && rt.events.agents.getByLeaseToken(token)),
    nativeSurfaces: surfaceState.nativeSurfaces,
    nativeLive: shared.sharedNativeLive,
    mockGateway: surfaceState.mockGateway,
    simulatorStatusCache: surfaceState.simulatorStatusCache,
  });
  if (!surfaceResult) return ROUTE_PASS_THROUGH;
  if (typeof surfaceResult.stream === 'function') {
    return await surfaceResult.stream(response, request);
  }
  return surfaceResult.raw
    ? deps.http.send(response, surfaceResult.status, surfaceResult.body, surfaceResult.headers)
    : deps.http.json(response, surfaceResult.status, surfaceResult.body, surfaceResult.headers);
}

/**
 * 统一委托 `handleServiceLoginConfigRequest`。
 * @param {ProjectRouteContext} ctx
 */
async function handleServiceLoginConfig(ctx) {
  const { request, response, meta, rt, subpath, origin, deps } = ctx;
  const result = await handleServiceLoginConfigRequest(request, {
    subpath,
    origin,
    meta,
    rt,
    profileDir: deps.runtime.resolveEffectiveProfileDir(meta),
    miyooHomeDir: deps.runtime.capturedMiyooHome,
    isPublicReview: deps.network.isPublicReview,
    verifyPageToken: rt.verifyPageToken,
    loadRuntime: rt.load,
    onMutated: rt.events.notifyChangesUpdated,
  });
  if (!result) return ROUTE_PASS_THROUGH;
  return deps.http.json(response, result.status, result.body, result.headers);
}

/** @param {{ tokenAgent: any, payload: any, targetId: string, ctx: ProjectRouteContext }} opts */
async function authorizeDelegatedPresenceTarget({ tokenAgent, payload, targetId, ctx }) {
  if (!tokenAgent || !targetId?.startsWith('bot:')) return false;
  const reqBatchId = typeof payload?.batchId === 'string' && payload.batchId.trim() ? payload.batchId.trim() : null;
  if (!reqBatchId) return false;
  const callerSid = normalizeOrcaSessionId(ctx.rt.events.agents.getRoutingCandidate(tokenAgent.agentId)?.sessionId);
  const descDir = ctx.rt?.descDir ?? (ctx.meta?.projectDir ? path.join(ctx.meta.projectDir, 'canvas') : null);
  if (!callerSid || !descDir) return false;
  const changesDoc = await readOptionalJson(path.join(descDir, 'changes.json')).catch(error => {
    console.warn(`[miyoo-presence] authorizeDelegatedTarget: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  });
  const batch = Array.isArray(changesDoc?.batches)
    ? changesDoc.batches.find((/** @type {any} */ b) => b?.batchId === reqBatchId)
    : null;
  return Boolean(batch && batch.agentId === targetId && normalizeOrcaSessionId(batch.executorSessionId) === callerSid);
}

/** @param {ProjectRouteContext} ctx */
async function handleMcpFastpathRoute(ctx) {
  const { request, response, meta, rt, origin, deps, shared } = ctx;
  const resolvedProfileDir = deps.runtime.resolveEffectiveProfileDir(meta)
    ?? (meta?.projectId ? profileDirFor(meta.projectId, deps.runtime.capturedMiyooHome) : null);
  const collabState = shared.getCollabProjectState(meta);
  /** @type {any} */
  const fastpathResult = await handleMcpFastpath(request, /** @type {any} */ ({
    origin,
    meta,
    rt,
    profileDir: resolvedProfileDir,
    miyooHomeDir: deps.runtime.capturedMiyooHome,
    hostAdapter: deps.services.hostAdapter,
    serverPort: deps.runtime.getServerPort?.() ?? null,
    componentRecommendations: collabState.componentRecommendations,
    isPublicReview: deps.network.isPublicReview,
    readJsonBody,
    verifyControlToken: (/** @type {any} */ token) => deps.security.validControlToken(token, deps.security.controlToken),
    verifyAgentToken: (/** @type {any} */ token) => rt.events.agents.getByLeaseToken(token),
  }));
  return deps.http.json(response, fastpathResult.status, fastpathResult.body, fastpathResult.headers);
}

/**
 * 构建协作、场景与多端 Surface 路由处理器映射表（按声明式注册表 id 索引）。
 * @returns {Record<string, ProjectRouteHandler>}
 */
export function createCollabRouteHandlers() {
  return {
    presence: async ctx => {
      const { request, response, rt, subpath, origin, deps } = ctx;
      const leaseToken = request.headers['x-miyoo-agent-token'];
      const tokenAgent = leaseToken !== undefined ? rt.events.agents.getByLeaseToken(leaseToken) : null;
      if (leaseToken !== undefined && !tokenAgent) {
        return deps.http.json(response, 403, { message: 'Agent 租约令牌缺失或无效' });
      }
      const { status, body, headers } = await handlePresence(rt.events.presence, request, subpath, origin, /** @type {any} */ ({
        overrideAgentId: tokenAgent?.agentId ?? null, defaultName: tokenAgent?.name ?? null,
        defaultColor: tokenAgent?.color ?? null, defaultAgentType: tokenAgent?.agentType ?? null,
        isProtectedAgentId: (/** @type {string} */ id) => Boolean(rt.events.agents.getRoutingCandidate(id)),
        authorizeDelegatedTarget: (/** @type {any} */ payload, /** @type {string} */ targetId) => authorizeDelegatedPresenceTarget({ tokenAgent, payload, targetId, ctx }),
        ...buildLocalTokenVerifiers(ctx), authedByAgentToken: Boolean(tokenAgent), requirePageToken: true,
      }));
      if (status === 200 && request.method === 'POST' && body?.agent?.agentId) {
        rt.events.agents.recordActivity(body.agent.agentId, {
          boardId: body.agent.boardId ?? null,
          sceneId: body.agent.sceneId ?? null,
        });
      }
      return deps.http.json(response, status, body, headers);
    },

    'agents-bots': async ctx => {
      const { request, response, meta, rt, subpath, origin, deps } = ctx;
      /** @type {any} */
      const botsRes = await handleAgentsBotsRoute(request, subpath, origin, /** @type {any} */ ({
        projectDir: meta.projectDir,
        profileDir: deps.runtime.resolveEffectiveProfileDir(meta),
        projectId: meta.projectId,
        hostAdapter: deps.services.hostAdapter,
        isPublicReview: deps.network.isPublicReview,
        verifyPageToken: rt.verifyPageToken,
      }));
      if (!botsRes) return ROUTE_PASS_THROUGH;
      return botsRes.raw
        ? deps.http.send(response, botsRes.status, botsRes.body, botsRes.headers)
        : deps.http.json(response, botsRes.status, botsRes.body, botsRes.headers);
    },

    agents: async ctx => {
      const { status, body, headers } = await ctx.rt.events.sessionsBridge.handleAgentsRoute(
        ctx.request, ctx.subpath, ctx.origin, { ...buildLocalTokenVerifiers(ctx), readOptionalJson },
      );
      return ctx.deps.http.json(ctx.response, status, body, headers);
    },

    previews: async ctx => {
      const { status, body, headers } = await handlePreviews(ctx.rt.events.previews, ctx.request, ctx.subpath, {
        origin: ctx.origin, host: ctx.deps.runtime.getHost(), load: ctx.rt.load, ...buildLocalTokenVerifiers(ctx), requirePageToken: true,
      });
      return ctx.deps.http.json(ctx.response, status, body, headers);
    },

    changes: async ctx => {
      const { request, response, meta, rt, subpath, origin, deps } = ctx;
      const presenceById = new Map(
        rt.events.presence.snapshot().agents.map((/** @type {any} */ agent) => [agent.agentId, agent]),
      );
      try {
        await rt.events.sessionsBridge.reloadDoc();
      } catch { /* 会话快照重载失败时沿用当前内存路由表 */ }
      const connectedAgents = rt.events.sessionsBridge.listRoutingCandidates().map((/** @type {any} */ entry) => {
        const live = presenceById.get(entry.agentId);
        return {
          ...entry,
          working: Boolean(live && live.action !== 'idle'),
          workingBoardId: live?.boardId ?? null,
          workingSceneId: live?.sceneId ?? null,
        };
      });
      /** @type {any} */
      const changesRes = await handleChangesRequest(request, /** @type {any} */ ({
        pathname: subpath,
        origin,
        projectDir: meta.projectDir,
        profileDir: deps.runtime.resolveEffectiveProfileDir(meta),
        hostAdapter: deps.services.hostAdapter,
        directManager: deps.services.directManager,
        serverInstanceId: deps.runtime.serverInstanceId,
        ...buildLocalTokenVerifiers(ctx),
        requirePageToken: true,
        withInternalWrite: resolveRtInternalWrite(rt),
        onMutated: buildRtOnMutated(rt),
        onDirectSettled: (/** @type {{ sessionId?: string }} */ { sessionId } = {}) => rt.events.sessionsBridge.clearLaunching(sessionId),
        hasActiveSseClients: () => rt.events.clientCount() > 0,
        onObserverUpdate: rt.events.emitThreadStream,
        onSessionReplaced: () => {
          void Promise.resolve(rt.events.sessionsBridge?.reloadDoc?.()).catch(error => {
            if (error) console.warn('[miyoo-server] sessions reloadDoc failed:', error.message ?? error);
          });
        },
        media: rt.media,
        connectedAgents,
        presenceHub: rt.events.presence,
        askUserHub: rt.events.askUser,
        miyooHomeDir: deps.runtime.capturedMiyooHome,
      }));
      return deps.http.json(response, changesRes.status, changesRes.body, changesRes.headers);
    },

    'requirement-board': handleRequirementBoard, 'requirement-board-metrics': handleRequirementBoard,
    ...Object.fromEntries(COMPONENT_LIBRARY_ROUTE_IDS.map(id => [id, handleComponentLibrary])),

    'connect-proxy': async ctx => {
      const { request, response, meta, rt, subpath, origin, deps } = ctx;
      const result = await handleConnectProxyRequest(request, {
        subpath, origin, meta, profileDir: deps.runtime.resolveEffectiveProfileDir(meta),
        miyooHomeDir: deps.runtime.capturedMiyooHome, verifyPageToken: rt.verifyPageToken,
        loadRuntime: rt.load, withInternalWrite: resolveRtInternalWrite(rt), onMutated: buildRtOnMutated(rt),
      });
      if (!result) return ROUTE_PASS_THROUGH;
      return deps.http.json(response, result.status, result.body, result.headers);
    },
    'service-login-config': handleServiceLoginConfig,

    scenarios: async ctx => {
      const { request, response, meta, rt, subpath, origin, deps } = ctx;
      if (!matchScenariosRoute(subpath)) return ROUTE_PASS_THROUGH;
      /** @type {any} */
      const result = await handleScenariosRequest(request, /** @type {any} */ ({
        subpath,
        origin,
        meta,
        descDir: rt.descDir,
        profileDir: deps.runtime.resolveEffectiveProfileDir(meta),
        miyooHomeDir: deps.runtime.capturedMiyooHome,
        identityStore: rt.identityStore,
        traffic: rt.traffic,
        ...buildLocalTokenVerifiers(ctx),
        readJson: readJsonBody,
        load: rt.load,
        onMutated: rt.events.notifyChangesUpdated,
      }));
      if (!result) return ROUTE_PASS_THROUGH;
      return deps.http.json(response, result.status, result.body, result.headers);
    },

    'v14-ask-user': handleV14,
    'v14-threads': handleV14,
    'v14-agent-capabilities': handleV14,

    'miniapp-runtime': async ctx => {
      const { request, response, meta, rt, subpath, origin, deps, shared } = ctx;
      if (deps.network.isPublicReview || !shared.sharedMiniappRuntime) {
        return deps.http.json(response, 403, { ok: false, code: 'PUBLIC_ROUTE_FORBIDDEN', message: '公网评审模式禁止访问本地小程序运行时接口' });
      }
      const miniappResult = await shared.sharedMiniappRuntime.handleRoute(request, subpath, {
        origin,
        meta,
        rt,
        profileDir: deps.runtime.resolveEffectiveProfileDir(meta),
        isPublicReview: deps.network.isPublicReview,
        readJsonBody,
        verifyControlToken: (/** @type {any} */ token) => deps.security.validControlToken(token, deps.security.controlToken),
        verifyAgentToken: (/** @type {any} */ token) => Boolean(typeof token === 'string' && token && rt.events.agents.getByLeaseToken(token)),
      });
      if (!miniappResult) return ROUTE_PASS_THROUGH;
      return deps.http.json(response, miniappResult.status, miniappResult.body, miniappResult.headers);
    },

    'surfaces-native-surfaces': handleSurfaces,
    'surfaces-miniapp-sandbox': handleSurfaces,
    'surfaces-local': handleSurfaces,

    'layout-guard': async ctx => {
      const layoutGuardResult = await handleLayoutGuardRoute(ctx.request, {
        subpath: ctx.subpath, origin: ctx.origin, layoutGuard: ctx.rt.events.layoutGuard,
        onRestored: ctx.rt.events.notifyChangesUpdated, ...buildLocalTokenVerifiers(ctx), requirePageToken: true,
      });
      if (!layoutGuardResult) return ROUTE_PASS_THROUGH;
      return ctx.deps.http.json(ctx.response, layoutGuardResult.status, layoutGuardResult.body, layoutGuardResult.headers);
    },

    'mcp-fastpath': handleMcpFastpathRoute,
  };
}
