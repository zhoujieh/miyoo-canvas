// @ts-check
/**
 * 项目内 HTTP 请求分发器：收敛为分层 `ProjectRouteDeps` / `ProjectRouteContext`，
 * 并由 `PROJECT_ROUTE_REGISTRY` 单一真源声明表驱动全部路由分发。
 */

import { createMiniappRuntimeManager } from './miniapp-runtime.mjs';
import { createNativeLiveSessionManager } from './native-live-session.mjs';
import { createProjectIconResolver } from './project-icon.mjs';
import { createCollabRouteHandlers } from './project-route-collab-handlers.mjs';
import { createCoreRouteHandlers, handleDocumentPatch } from './project-route-core-handlers.mjs';
import {
  PROJECT_ROUTE_REGISTRY,
  createProjectRouteDispatcher,
} from './project-routes-registry.mjs';
import { enforcePublicProjectAccess } from './public-auth.mjs';
import { createVoiceLocalAsrService } from './voice-local-asr.mjs';
import { createLocalPolishManager } from './voice-local-polish.mjs';

/**
 * @typedef {import('./project-routes-registry.mjs').ProjectRouteDeps} ProjectRouteDeps
 * @typedef {import('./project-routes-registry.mjs').ProjectRouteSharedServices} ProjectRouteSharedServices
 */

/**
 * 兼容分层 `ProjectRouteDeps` 与存量扁平调用形态（如隔离单测），统一规范为分层结构。
 * @param {any} raw
 * @returns {ProjectRouteDeps}
 */
function normalizeProjectRouteDeps(raw) {
  if (raw && raw.security && raw.services && raw.runtime && raw.http) {
    return {
      network: raw.network,
      cloudConfig: raw.cloudConfig,
      security: raw.security,
      services: raw.services,
      runtime: raw.runtime,
      http: raw.http,
      options: raw.options ?? {},
    };
  }
  return {
    network: raw.network,
    cloudConfig: raw.cloudConfig,
    security: {
      controlToken: raw.controlToken,
      validControlToken: raw.validControlToken,
      rateLimiter: raw.rateLimiter,
    },
    services: {
      hostAdapter: raw.hostAdapter,
      directManager: raw.directManager,
      voiceSummarizer: raw.voiceSummarizer,
      browserSttManager: raw.browserSttManager,
      frames: raw.frames,
      wsRegistry: raw.wsRegistry,
    },
    runtime: {
      capturedMiyooHome: raw.capturedMiyooHome,
      serverInstanceId: raw.serverInstanceId,
      runtimes: raw.runtimes,
      getOrLoadRuntime: raw.getOrLoadRuntime,
      resolveEffectiveProfileDir: raw.resolveEffectiveProfileDir,
      getBoundNetwork: raw.getBoundNetwork,
      getHost: raw.getHost,
      getServerPort: raw.getServerPort,
    },
    http: {
      serveHtml: raw.serveHtml,
      send: raw.send,
      json: raw.json,
      types: raw.types,
    },
    options: raw.options ?? {},
  };
}

/**
 * 创建项目内路由请求处理器与资源释放钩子。
 * @param {ProjectRouteDeps | Record<string, any>} rawDeps
 */
export function createProjectRequestHandler(rawDeps) {
  const deps = normalizeProjectRouteDeps(rawDeps);
  const { network, cloudConfig, security, services, runtime, http, options = {} } = deps;

  const sharedNativeLive = network?.isPublicReview ? null : createNativeLiveSessionManager();
  const sharedMiniappRuntime = network?.isPublicReview ? null : createMiniappRuntimeManager({
    miyooHomeDir: runtime.capturedMiyooHome,
    ...options.miniappRuntimeOptions,
  });
  const projectIconResolver = options.projectIconResolver ?? createProjectIconResolver(options.projectIconOptions);
  /** @type {any} */
  let localAsrService = null;
  /** @type {any} */
  let localPolishManager = null;

  /** @type {ProjectRouteSharedServices} */
  const shared = {
    sharedNativeLive,
    sharedMiniappRuntime,
    projectIconResolver,
    getLocalAsrService: () => (localAsrService ??= createVoiceLocalAsrService({
      miyooHomeDir: runtime.capturedMiyooHome,
      ...options.voiceLocalAsrOptions,
    })),
    getLocalPolishManager: () => (localPolishManager ??= createLocalPolishManager({
      miyooHomeDir: runtime.capturedMiyooHome,
      ...options.voiceLocalPolishOptions,
    })),
  };

  const dispatchRoute = createProjectRouteDispatcher(PROJECT_ROUTE_REGISTRY, {
    ...createCoreRouteHandlers(),
    ...createCollabRouteHandlers(),
  });

  /**
   * @param {any} request
   * @param {any} response
   * @param {any} meta
   * @param {string} subpath
   * @param {string} [rawSearch]
   */
  const handleProjectRequest = async function handleProjectRequest(request, response, meta, subpath, rawSearch = '') {
    const boundNetwork = runtime.getBoundNetwork();
    const origin = boundNetwork.origin;
    let publicSession = null;
    let releaseSse = null;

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
        rateLimiter: security.rateLimiter,
        send: http.send,
        json: http.json,
        onLogout: (/** @type {string} */ key) => {
          runtime.runtimes.get(meta.slug)?.identityStore?.evictVisitor?.(key);
          services.wsRegistry.disconnectVisitor(meta.slug, key);
        },
      });
      if (auth.handled) return;
      if (auth.unauthenticatedShell) return await http.serveHtml(response, { pageToken: null, sources: "'none'" });
      publicSession = auth.session;
      releaseSse = auth.releaseSse ?? null;
    }

    const rt = await runtime.getOrLoadRuntime(meta);
    rt.lastActivity = Date.now();
    const baseCtx = {
      request,
      response,
      meta,
      rt,
      subpath,
      rawSearch,
      origin,
      boundNetwork,
      projectBase: `/${meta.slug}/`,
      publicSession,
      releaseSse,
      deps,
      shared,
    };

    const handled = await dispatchRoute(baseCtx);
    if (handled) return;

    if (!['GET', 'PATCH'].includes(request.method)) {
      return http.send(response, 405, '请求方法不受支持', { Allow: 'GET, PATCH' });
    }
    if (request.method === 'PATCH') {
      return await handleDocumentPatch(baseCtx, undefined);
    }
    return http.send(response, 404, '路径不存在');
  };

  handleProjectRequest.stopForProject = (/** @type {string} */ projectDir) => sharedMiniappRuntime?.stopForProject?.(projectDir);
  handleProjectRequest.dispose = () => {
    sharedNativeLive?.dispose?.();
    void sharedMiniappRuntime?.dispose?.();
    void localAsrService?.dispose?.();
    localPolishManager?.dispose?.();
  };

  return handleProjectRequest;
}
