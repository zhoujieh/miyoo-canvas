// @ts-check
/**
 * 项目内 HTTP 请求分发器：受控领域服务状态统一由 `DomainServiceContainer` 管理，
 * 并由 `PROJECT_ROUTE_REGISTRY` 单一真源声明表驱动全部路由分发
 */

import { collabDomain } from '../collab/index.mjs';
import { createFigmaImportManager } from '../surfaces/figma/figma-import-service.mjs';
import { createFramesFigmaRouteHandlers } from '../surfaces/frames/frame-figma-routes.mjs';
import { createProjectIconResolver } from './project-icon.mjs';
import { createDomainServiceContainer } from '../service-container.mjs';
import { surfacesDomain } from '../surfaces/index.mjs';
import { voiceDomain } from '../voice/index.mjs';
import { createCollabRouteHandlers } from './project-route-collab-handlers.mjs';
import { createCoreRouteHandlers, handleDocumentPatch } from './project-route-core-handlers.mjs';
import {
  PROJECT_ROUTE_REGISTRY,
  createProjectRouteDispatcher,
} from './project-routes-registry.mjs';
import { enforcePublicProjectAccess } from '../security-public/public-auth.mjs';

/**
 * @typedef {import('./project-routes-registry.mjs').ProjectRouteDeps} ProjectRouteDeps
 * @typedef {import('./project-routes-registry.mjs').ProjectRouteSharedServices} ProjectRouteSharedServices
 */

/**
 * 兼容分层 `ProjectRouteDeps` 与存量扁平调用形态（如隔离单测），统一规范为分层结构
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
      domainContainer: raw.domainContainer ?? null,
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
    domainContainer: raw.domainContainer ?? null,
    options: raw.options ?? {},
  };
}

/** @param {ProjectRouteDeps} deps */
function resolveRouteDomainContainer(deps) {
  if (deps.domainContainer) return { container: deps.domainContainer, ownsContainer: false };
  const container = createDomainServiceContainer(
    [surfacesDomain, voiceDomain, collabDomain],
    {
      network: deps.network,
      cloudConfig: deps.cloudConfig,
      capturedMiyooHome: deps.runtime.capturedMiyooHome,
      options: deps.options ?? {},
    },
  );
  return { container, ownsContainer: true };
}

/** @param {{ request: any, response: any, meta: any, subpath: string, rawSearch: string, deps: ProjectRouteDeps }} opts */
async function authenticateProjectRequestIfNeeded({ request, response, meta, subpath, rawSearch, deps }) {
  const { network, cloudConfig, security, services, runtime, http } = deps;
  const boundNetwork = runtime.getBoundNetwork();
  const origin = boundNetwork.origin;
  if (!network.isPublicReview) {
    return { handled: false, unauthenticatedShell: false, origin, boundNetwork, publicSession: null, releaseSse: null };
  }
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
    trustProxy: cloudConfig.trustProxy !== false,
    send: http.send,
    json: http.json,
    onLogout: (/** @type {string} */ key) => {
      runtime.runtimes.get(meta.slug)?.identityStore?.evictVisitor?.(key);
      services.wsRegistry.disconnectVisitor(meta.slug, key);
    },
  });
  if (auth.handled) {
    return { handled: true, unauthenticatedShell: false, origin, boundNetwork, publicSession: null, releaseSse: null };
  }
  return {
    handled: false,
    unauthenticatedShell: Boolean(auth.unauthenticatedShell),
    origin,
    boundNetwork,
    publicSession: auth.session ?? null,
    releaseSse: auth.releaseSse ?? null,
  };
}

/**
 * 创建项目内路由请求处理器与资源释放钩子
 * @param {ProjectRouteDeps | Record<string, any>} rawDeps
 */
export function createProjectRequestHandler(rawDeps) {
  const deps = normalizeProjectRouteDeps(rawDeps);
  const { runtime, http, options = {} } = deps;
  const { container, ownsContainer } = resolveRouteDomainContainer(deps);
  let fallbackIconResolver = null;
  if (!container.has('figmaImportManager')) {
    container.registerServerService('figmaImportManager', {
      create: () => options.figmaImportManager ?? createFigmaImportManager({
        miyooHome: deps.runtime.capturedMiyooHome,
        ...(options.figmaImportOptions ?? {}),
      }),
      onProjectUnload: (/** @type {ReturnType<typeof createFigmaImportManager>} */ svc, /** @type {Record<string, unknown>} */ meta) => svc?.abortForProject?.(meta),
      dispose: (/** @type {ReturnType<typeof createFigmaImportManager>} */ svc) => svc?.dispose?.(),
    }, 'figma');
  }

  /** @type {ProjectRouteSharedServices} */
  const shared = {
    get sharedNativeLive() {
      return container.get('nativeLive');
    },
    get sharedMiniappRuntime() {
      return container.get('miniappRuntime');
    },
    get projectIconResolver() {
      if (container.has('projectIconResolver')) return container.get('projectIconResolver');
      return (fallbackIconResolver ??= options.projectIconResolver ?? createProjectIconResolver(options.projectIconOptions));
    },
    getLocalAsrService: () => container.get('localAsrService'),
    getLocalPolishManager: () => container.get('localPolishManager'),
    getSurfaceProjectState: meta => container.getProjectService(meta, 'surfaceProjectState'),
    getCollabProjectState: meta => container.getProjectService(meta, 'collabProjectState'),
    getFigmaImportManager: () => container.get('figmaImportManager'),
  };

  const dispatchRoute = createProjectRouteDispatcher(PROJECT_ROUTE_REGISTRY, {
    ...createCoreRouteHandlers(),
    ...createCollabRouteHandlers(),
    ...createFramesFigmaRouteHandlers(),
  });

  /**
   * @param {any} request
   * @param {any} response
   * @param {any} meta
   * @param {string} subpath
   * @param {string} [rawSearch]
   */
  const handleProjectRequest = async function handleProjectRequest(request, response, meta, subpath, rawSearch = '') {
    const authRes = await authenticateProjectRequestIfNeeded({ request, response, meta, subpath, rawSearch, deps });
    if (authRes.handled) return;
    if (authRes.unauthenticatedShell) return http.serveHtml(response, { pageToken: null, sources: "'none'" });

    const rt = await runtime.getOrLoadRuntime(meta);
    rt.lastActivity = Date.now();
    const baseCtx = {
      request,
      response,
      meta,
      rt,
      subpath,
      rawSearch,
      origin: authRes.origin,
      boundNetwork: authRes.boundNetwork,
      projectBase: `/${meta.slug}/`,
      publicSession: authRes.publicSession,
      releaseSse: authRes.releaseSse,
      deps,
      shared,
    };

    if (await dispatchRoute(baseCtx)) return;
    if (!['GET', 'PATCH'].includes(request.method)) {
      return http.send(response, 405, '请求方法不受支持', { Allow: 'GET, PATCH' });
    }
    if (request.method === 'PATCH') return handleDocumentPatch(baseCtx, undefined);
    return http.send(response, 404, '路径不存在');
  };

  handleProjectRequest.stopForProject = (/** @type {string | Record<string, any>} */ projectOrMeta) => {
    const meta = typeof projectOrMeta === 'string' ? { projectDir: projectOrMeta } : projectOrMeta;
    return container.unloadProject(meta);
  };
  handleProjectRequest.dispose = () => (ownsContainer ? container.dispose() : Promise.resolve());

  return handleProjectRequest;
}
