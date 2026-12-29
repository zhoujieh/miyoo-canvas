// @ts-check
import { randomBytes, randomUUID } from 'node:crypto';
import { accessSync, constants } from 'node:fs';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { disposeQuietly } from '@miyoo/schema/errors';
import { assertValidPublicSessionSecret, loadCloudConfig } from './cloud-config.mjs';
import { cleanRecentProjects, isBuiltinExampleProject } from './control.mjs';
import { createDocsBrowserEngine } from './docs-browser-engine.mjs';
import { resolveAndUpgradeDocsBrowserWs } from './docs-browser-routes.mjs';
import { createFrameContexts } from './frame-context.mjs';
import { createOrcaHostAdapter } from './host-wakeup.mjs';
import { createOrcaDirectManager } from './orca-direct.mjs';
import { DEFAULT_SERVER_PORT, miyooHome, resolveProjectLocation } from './project-location.mjs';
import { proxyRequest, proxyUpgrade, resolveProxyBoardContext, resolveProxyTarget } from './proxy.mjs';
import { buildScenarioProxyContext } from './proxy-scenarios.mjs';
import { enforcePublicRootAccess } from './public-auth.mjs';
import { createPublicAdminHandler } from './public-admin.mjs';
import { createFlatBoardRouteIndex, handleLegacyProxyRedirect, parsePublicPort, resolveServerNetworkConfig } from './public-host.mjs';
import { authorizePublicProxyHttp, redactHeadersAndSecrets } from './public-proxy-policy.mjs';
import { createPublicWsRegistry, handleWsUpgradeRequest } from './public-ws-upgrade.mjs';
import { createRateLimiter } from './rate-limit.mjs';
import { createProjectStateEngine } from './runtime-state-engine.mjs';
import { ensureSafeProcessCwd, isMainEntry, safeEqualText } from './runtime-utils.mjs';
import {
  TRUST_DOMAINS,
  enforceZeroTrustRoute,
  redactOutboundPayload,
  verifySameOriginAndPageToken,
} from './security-gateway.mjs';
import { createProjectRequestHandler } from './server-project-routes.mjs';
import { acquireLock, createProjectRegistryManager } from './server-registry.mjs';
import { appendOpLog, closeAllLedgers, getOpLogSince, listOpLog } from './sqlite-ledger.mjs';
import { buildProjectsListPayload, readJsonBodyLimited as readJsonBody } from './v14-routes.mjs';
import { RUNTIME_VERSION } from './version.mjs';
import { createBrowserSttManager } from './voice-browser-stt.mjs';
import { createVoiceSummarizer } from './voice-summarize.mjs';

export {
  acquireLock,
  appendOpLog,
  closeAllLedgers,
  createProjectStateEngine,
  enforceZeroTrustRoute,
  getOpLogSince,
  listOpLog,
  redactOutboundPayload,
  TRUST_DOMAINS,
};

const defaultPort = DEFAULT_SERVER_PORT;
/**
 * @param {string[]} candidates
 * @param {string} relFile
 * @param {number} [fallbackIndex]
 */
function firstReadable(candidates, relFile, fallbackIndex = 0) {
  for (const dir of candidates) {
    try {
      accessSync(path.join(dir, relFile), constants.R_OK);
      return dir;
    } catch { /* 尝试下一候选目录。 */ }
  }
  return candidates.at(fallbackIndex);
}
const defaultProject = firstReadable([
  fileURLToPath(new URL('../test/fixtures/schema-v0/', import.meta.url)),
], path.join('canvas', 'canvas.json'), 0);
const resolveCanvasDist = () => firstReadable([
  process.env.MIYOO_CANVAS_DIST,
  fileURLToPath(new URL('../canvas-dist/', import.meta.url)),
  fileURLToPath(new URL('../canvas/dist/', import.meta.url)),
  fileURLToPath(new URL('../../canvas/dist/', import.meta.url)),
].filter(/** @param {string | undefined} v @returns {v is string} */ v => Boolean(v)), 'index.html', -1);

/** @type {Record<string, string>} */
const types = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon',
};

/** @type {import('./server-types-b.d.mts').SendFn} */
const send = (response, status, body, headers = {}) => {
  const hasContentType = Object.keys(headers).some(key => key.toLowerCase() === 'content-type');
  const nextHeaders = typeof body === 'string' && !hasContentType
    ? { 'Content-Type': 'text/plain; charset=utf-8', ...headers }
    : headers;
  response.writeHead(status, nextHeaders);
  response.end(body);
};
/** @type {import('./server-types-b.d.mts').JsonFn} */
const json = (response, status, body, headers) => send(
  response,
  status,
  JSON.stringify(body),
  { 'Content-Type': 'application/json; charset=utf-8', ...headers },
);

const validControlToken = safeEqualText;

/** @param {Record<string, any>} [options] */
export async function start(options = {}) {
  const network = resolveServerNetworkConfig(options);
  const {
    project = defaultProject,
    profile,
    port = defaultPort,
    lock = port > 0,
    idleMs = Number(process.env.MIYOO_IDLE_MS) || 0,
    hostAdapter = network.isPublicReview ? null : createOrcaHostAdapter(),
    directManager = network.isPublicReview ? { close() {} } : createOrcaDirectManager(),
  } = options;
  const cloudConfig = await loadCloudConfig(options);
  if (network.isPublicReview) assertValidPublicSessionSecret(cloudConfig.sessionSecret);
  const rateLimiter = createRateLimiter(options.rateLimits);
  const capturedMiyooHome = miyooHome(options.miyooHome);
  const voiceSummarizer = createVoiceSummarizer({ miyooHomeDir: capturedMiyooHome, ...options.voiceSummarizerOptions });
  const browserSttManager = createBrowserSttManager({ miyooHomeDir: capturedMiyooHome, ...options.browserSttOptions });
  const docsBrowserEngine = network.isPublicReview
    ? null
    : (options.docsBrowserEngine ?? createDocsBrowserEngine({ miyooHomeDir: capturedMiyooHome, ...options.docsBrowserOptions }));
  const explicitProjectProvided = options.project !== undefined;
  const dist = options.dist ?? resolveCanvasDist();
  const controlToken = randomBytes(32).toString('hex');
  const serverInstanceId = randomUUID();
  /** @type {(() => Promise<void>) | undefined} */
  let release;
  /** @type {string | undefined} */
  let host;
  /** @type {any} */
  let boundNetwork;
  /** @type {NodeJS.Timeout | undefined} */
  let idleTimer;
  /** @type {http.Server} */
  let server;
  let lastActivity = Date.now(), closing = false;
  /** @type {Set<any>} */
  const proxyResponses = new Set();
  const frames = createFrameContexts();
  const flatBoardRoutes = createFlatBoardRouteIndex();
  const wsRegistry = createPublicWsRegistry();
  /** @type {any} */
  let publicAdminHandler;

  const {
    projectsBySlug,
    runtimes,
    resolveEffectiveProfileDir,
    reconcileProject,
    registerMeta,
    syncRegistry,
    getVisibleMetas,
    getOrLoadRuntime,
    resolveRuntimeForProxyHost,
    resolveRuntimeForLegacyHost,
  } = createProjectRegistryManager({
    network,
    cloudConfig,
    capturedMiyooHome,
    serverInstanceId,
    hostAdapter,
    directManager,
    validControlToken,
    getHost: () => host,
    flatBoardRoutes,
    wsRegistry,
    options,
  });

  if (!network.isPublicReview) {
    try {
      await cleanRecentProjects({ miyooHomeDir: capturedMiyooHome });
    } catch (error) {
      console.warn(`[miyoo-server] 清理项目登记表失败，已跳过继续启动: ${redactHeadersAndSecrets(/** @type {any} */ (error)?.message ?? String(error))}`);
    }
    await syncRegistry();
  } else {
    for (const cfg of cloudConfig.projects.values()) {
      if (cfg.projectDir) await registerMeta({ projectDir: cfg.projectDir, profileDir: null, slug: cfg.slug, isBuiltin: false });
    }
  }

  let primaryMeta;
  if (explicitProjectProvided || projectsBySlug.size === 0) {
    const location = await resolveProjectLocation(project);
    primaryMeta = await registerMeta({
      projectDir: location.root,
      profileDir: network.isPublicReview ? null : (profile === undefined ? undefined : path.resolve(profile)),
      slug: options.slug,
      isBuiltin: await isBuiltinExampleProject(location.root),
    });
  } else {
    primaryMeta = projectsBySlug.values().next().value;
  }

  const listProjectsPayload = () => buildProjectsListPayload({
    syncRegistry,
    getVisibleMetas,
    runtimes,
    isPublicReview: network.isPublicReview,
  });

  /** @param {any} response @param {{ pageToken?: string | null, sources?: string, connectSources?: string | null }} [opts] */
  const serveHtml = async (response, { pageToken = null, sources = "'none'", connectSources = null } = {}) => {
    const file = path.join(dist, 'index.html');
    let body = await readFile(file);
    const metas = [
      ...(network.isPublicReview ? ['<meta name="miyoo-server-mode" content="public-review">'] : []),
      ...(pageToken ? [`<meta name="miyoo-page-token" content="${pageToken}">`] : []),
    ];
    if (metas.length) {
      body = Buffer.from(
        body.toString('utf8').replace(/<head>/i, `<head>\n  ${metas.join('\n  ')}`),
        'utf8',
      );
    }
    return send(response, 200, body, {
      'Content-Type': types['.html'],
      'Content-Security-Policy': "default-src 'self'; " + (connectSources ? `connect-src ${connectSources}; ` : '') + "img-src 'self' data: blob: http: https:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; frame-src " +
        sources + "; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    });
  };

  const handleProjectRequest = createProjectRequestHandler({
    network,
    cloudConfig,
    security: {
      controlToken,
      validControlToken,
      rateLimiter,
    },
    services: {
      hostAdapter,
      directManager,
      voiceSummarizer,
      browserSttManager,
      docsBrowserEngine,
      frames,
      wsRegistry,
    },
    runtime: {
      capturedMiyooHome,
      serverInstanceId,
      runtimes,
      getOrLoadRuntime,
      resolveEffectiveProfileDir,
      getBoundNetwork: () => boundNetwork,
      getHost: () => host,
      getServerPort: () => {
        const addr = server?.address();
        return addr && typeof addr === 'object' ? addr.port : null;
      },
    },
    http: {
      serveHtml,
      send,
      json,
      types,
    },
    options,
  });

  publicAdminHandler = createPublicAdminHandler({
    network,
    cloudConfig,
    rateLimiter,
    capturedMiyooHome,
    projectsBySlug,
    runtimes,
    wsRegistry,
    getBoundNetwork: () => boundNetwork,
    send,
    json,
  });

  /** @type {() => Promise<void>} */
  let close;
  server = http.createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cache-Control', 'no-store');
    const reqHost = request.headers.host ?? '';
    const hostMatch = boundNetwork ? boundNetwork.matchHost(reqHost) : { kind: 'invalid' };
    const isMainHost = hostMatch.kind === 'main';
    if (!host || hostMatch.kind === 'invalid') {
      return send(response, 421, boundNetwork ? `Host 不匹配，请使用 ${boundNetwork.origin}` : 'Host 不匹配');
    }
    if (!release) return send(response, 503, '服务正在启动');
    const reqUrl = request.url ?? '/';
    const qIdx = reqUrl.indexOf('?');
    const rawPath = qIdx === -1 ? reqUrl : reqUrl.slice(0, qIdx);
    const rawSearch = qIdx === -1 ? '' : reqUrl.slice(qIdx + 1);
    let pathname;
    try {
      pathname = decodeURIComponent(rawPath);
    } catch {
      return send(response, 400, '请求路径无效');
    }
    if (pathname === '/api/frame-context') {
      if (!isMainHost) return send(response, 421);
      if (network.isPublicReview) return json(response, 403, { ok: false, code: 'PUBLIC_ROUTE_FORBIDDEN', message: '公网评审模式禁止访问该接口' });
      return send(response, frames.bind(request, boundNetwork.origin));
    }
    if (!isMainHost) {
      lastActivity = Date.now();
      if (/^\/api\/(?:annotations\/media|open-external|board-snapshot|snapshot-(?:image|asset)|status|shutdown)$|^\/api\/(?:projects|changes|previews|boards|services|identities|mocks|docs-browser|component-library|requirement-board)(?:\/|$)|^\/[a-z0-9-]+\/api\/(?:boards\/|services(?:\/|$)|identities(?:\/|$)|mocks(?:\/|$)|docs-browser(?:\/|$)|component-library(?:\/|$)|requirement-board(?:\/|$)|snapshot-(?:image|asset)$|project-icon$)/.test(pathname)) {
        return send(response, 421, `Host 不匹配，请使用 ${boundNetwork.origin}`);
      }
      if (hostMatch.kind === 'legacy-proxy') {
        return handleLegacyProxyRedirect({ request, response, hostMatch, network, host, boundNetwork, resolveRuntimeForLegacyHost, send });
      }
      proxyResponses.add(response);
      response.once('close', () => proxyResponses.delete(response));
      try {
        const rt = await resolveRuntimeForProxyHost(hostMatch);
        if (!rt) return send(response, network.isPublicReview ? 401 : 421, network.isPublicReview ? '请先通过项目口令验证' : `Host 不匹配，请使用 ${boundNetwork.origin}`);
        const publicSession = network.isPublicReview ? authorizePublicProxyHttp({
          request,
          response,
          slug: rt.meta.slug,
          projectConfig: cloudConfig.projects.get(rt.meta.slug) ?? null,
          globalSecret: cloudConfig.sessionSecret,
          rateLimiter,
          send,
          json,
        }) : null;
        if (network.isPublicReview && !publicSession) return;
        rt.lastActivity = Date.now();
        const loaded = await rt.load();
        const { routing } = loaded;
        const resolved = resolveProxyTarget(routing, hostMatch.canonicalHost, rt.events.previews.active());
        if (resolved.kind === 'preview-offline') return send(response, 503, '预览未登记或已下线');
        if (resolved.kind === 'invalid') return send(response, 421, `Host 不匹配，请使用 ${boundNetwork.origin}`);
        const resolvedBoardContext = resolveProxyBoardContext(loaded, resolved.service, resolved.preview, reqUrl, request.headers.referer, resolved.board?.id);
        const boardContext = {
          ...resolvedBoardContext,
          ...buildScenarioProxyContext({
            resolved,
            routing,
            identityStore: rt.identityStore,
            traffic: rt.traffic,
            mainCookieMirror: rt.mainCookieMirror,
            mockHitTracker: rt.mockHitTracker,
            publicSession,
            isPublicReview: network.isPublicReview,
          }),
          trafficBoardId: resolved.board?.id || resolvedBoardContext.boardId || null,
          isIsolatedBoardSubdomain: Boolean(resolved.board?.id),
          bypassStaticCache: rt.reloadEpochs.isActive({
            serviceId: resolved.service.id,
            boardId: resolved.board?.id ?? null,
            resolvedBoardId: resolvedBoardContext.boardId || null,
            requestUrl: request.url,
            referer: request.headers.referer ?? '',
            isIsolatedSubdomain: Boolean(resolved.board?.id),
          }),
          isPublicReview: network.isPublicReview,
          cssCache: rt.cssCache,
          frames,
          /** @param {string} id */
          resolveFrame: id => resolveProxyBoardContext(loaded, resolved.service, resolved.preview, reqUrl, null, id),
          /** @param {string} serviceId */
          onOversized: serviceId => rt.events.markOversized(serviceId),
          /** @param {string} serviceId @param {boolean} includeShared @param {any} meta */
          onAuthChanged: (serviceId, includeShared, meta) => (meta?.isolatedBoardId ? rt.snapshots.invalidateBoard?.(meta.isolatedBoardId) : rt.snapshots.notifyAuthChanged?.(serviceId, includeShared)),
        };
        return proxyRequest(request, response, resolved.service, routing, boardContext);
      } catch {
        if (response.headersSent) return response.destroy();
        return send(response, 502, '无法加载代理服务');
      }
    }
    try {
      if (network.isPublicReview && publicAdminHandler.canHandle(pathname)) {
        const handled = await publicAdminHandler.handle(request, response, pathname);
        if (handled) return;
      }
      if (network.isPublicReview && enforcePublicRootAccess({ request, response, pathname, send, json })) return;
      if (pathname === '/api/status') {
        if (request.method !== 'GET') return send(response, 405, '请求方法不受支持', { Allow: 'GET' });
        const originErr = verifySameOriginAndPageToken(request, boundNetwork.origin, {
          allowFetchSiteNone: true,
          crossSiteMessage: '禁止跨站访问状态接口',
        });
        if (originErr) return json(response, originErr.status, originErr.body);
        let primaryRt = null;
        if (primaryMeta) {
          try { primaryRt = await getOrLoadRuntime(primaryMeta); } catch { primaryRt = null; }
        }
        const data = primaryRt
          ? await primaryRt.load().catch(/** @param {any} error */ error => ({ diagnostics: [{ level: 'error', path: '/', code: 'LOAD_ERROR', message: redactOutboundPayload(error.message) }] }))
          : { diagnostics: [] };
        const projects = await listProjectsPayload();
        const addr = server.address();
        const boundPortNum = addr && typeof addr === 'object' ? addr.port : port;
        return json(response, 200, {
          ok: true,
          version: RUNTIME_VERSION,
          pid: process.pid,
          port: boundPortNum,
          origin: boundNetwork.origin,
          slug: primaryMeta?.slug ?? null,
          projectDir: primaryMeta?.projectDir ?? null,
          profileDir: primaryMeta ? resolveEffectiveProfileDir(primaryMeta) ?? null : null,
          projectId: primaryMeta?.projectId ?? null,
          boardCount: data.canvas?.scenes?.length ?? 0,
          services: data.routing?.summary?.services ?? [],
          diagnostics: redactOutboundPayload(data.diagnostics ?? []),
          projects,
        });
      }
      if (pathname === '/api/shutdown') {
        if (request.method !== 'POST') return send(response, 405, '请求方法不受支持', { Allow: 'POST' });
        if (request.headers.origin !== undefined || request.headers['sec-fetch-site'] !== undefined) {
          return json(response, 403, { message: '禁止浏览器来源调用关闭接口' });
        }
        if (!validControlToken(request.headers['x-miyoo-control-token'], controlToken)) {
          return json(response, 403, { message: '控制令牌无效' });
        }
        response.once('finish', () => { void close(); });
        return json(response, 200, { ok: true, pid: process.pid });
      }
      if (pathname === '/api/projects') {
        if (request.method !== 'GET') return send(response, 405, '请求方法不受支持', { Allow: 'GET' });
        const originErr = verifySameOriginAndPageToken(request, boundNetwork.origin, {
          allowFetchSiteNone: true,
          crossSiteMessage: '禁止跨站访问项目列表接口',
        });
        if (originErr) return json(response, originErr.status, originErr.body);
        return json(response, 200, { ok: true, projects: await listProjectsPayload() });
      }
      if (pathname === '/api/projects/register') {
        if (request.method !== 'POST') return send(response, 405, '请求方法不受支持', { Allow: 'POST' });
        if (request.headers.origin !== undefined || request.headers['sec-fetch-site'] !== undefined) {
          return json(response, 403, { message: '禁止浏览器来源调用项目登记接口' });
        }
        if (lock && !validControlToken(request.headers['x-miyoo-control-token'], controlToken)) {
          return json(response, 403, { message: '控制令牌无效' });
        }
        const body = await readJsonBody(request);
        if (!body?.projectDir || typeof body.projectDir !== 'string') {
          return json(response, 400, { message: '缺少 projectDir' });
        }
        let meta;
        try {
          meta = await registerMeta({
            projectDir: body.projectDir,
            profileDir: body.profileDir ?? null,
            slug: body.slug,
            title: body.title,
          });
        } catch (error) {
          if (/** @type {any} */ (error)?.code === 'SLUG_CONFLICT') {
            return json(response, 409, { ok: false, code: 'SLUG_CONFLICT', message: /** @type {any} */ (error).message });
          }
          throw error;
        }
        await reconcileProject(meta);
        return json(response, 200, {
          ok: true,
          project: {
            slug: meta.slug,
            projectId: meta.projectId,
            projectDir: meta.projectDir,
            profileDir: meta.profileDir,
            title: meta.title,
            url: `/${meta.slug}/`,
          },
        });
      }

      lastActivity = Date.now();
      if (pathname === '/') {
        if (request.method !== 'GET') return send(response, 405, '请求方法不受支持', { Allow: 'GET' });
        if (rawSearch && new URLSearchParams(rawSearch).get('scene')) {
          if (projectsBySlug.size === 0) await syncRegistry();
          const visible = await getVisibleMetas();
          if (visible.length === 1) {
            response.writeHead(302, { Location: `/${visible[0].slug}/?${rawSearch}` });
            return response.end();
          }
        }
        return await serveHtml(response);
      }
      if (pathname.startsWith('/api/')) {
        return json(response, 404, {
          ok: false,
          code: 'LEGACY_CLIENT',
          message: '画布已升级为多项目按短名分路径（/<slug>/api/...），请升级插件并刷新页面',
        });
      }
      if (/^\/ui\/[\w.-]+\.(?:js|css|svg|png|woff2?|ttf)$/.test(pathname)) {
        if (request.method !== 'GET') return send(response, 405, '请求方法不受支持', { Allow: 'GET' });
        const file = path.join(dist, pathname.slice(4));
        const body = await readFile(file);
        const workerExtra = !network.isPublicReview && pathname === '/ui/voice-stt-worker.js' ? " script-src 'self' 'wasm-unsafe-eval';" : '';
        return send(response, 200, body, {
          'Content-Type': types[path.extname(file)],
          'Content-Security-Policy': `default-src 'self';${workerExtra} img-src 'self' data: blob: http: https:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; frame-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`,
        });
      }

      const slugMatch = /^\/([^/]+)(\/.*)?$/.exec(pathname);
      if (slugMatch) {
        const slug = slugMatch[1];
        const hasTrailing = slugMatch[2] !== undefined;
        const subpath = slugMatch[2] || '/';
        let meta = projectsBySlug.get(slug);
        if (!meta && !network.isPublicReview) {
          await syncRegistry();
          meta = projectsBySlug.get(slug);
        }
        if (!meta) return send(response, 404, '项目不存在');
        if (!hasTrailing && request.method === 'GET') {
          response.writeHead(302, { Location: '/' + slug + '/' + (rawSearch ? '?' + rawSearch : '') });
          return response.end();
        }
        return await handleProjectRequest(request, response, meta, subpath, rawSearch);
      }
      return send(response, 404, '路径不存在');
    } catch (error) {
      const err = /** @type {any} */ (error);
      if (response.headersSent) return response.destroy();
      if (err?.status === 413) return json(response, 413, { message: err.message }, { Connection: 'close' });
      if (err?.code === 'ENOENT') return send(response, 404, '文件不存在');
      console.error('[miyoo-server]', redactHeadersAndSecrets(err?.message ?? String(error)));
      return send(response, 500, '文件操作失败');
    }
  });
  const upgrades = new Set();
  /** @type {Map<string, number>} */
  const docsBrowserWsCounts = new Map();
  server.on('upgrade', (request, socket, head) => {
    const rawUrl = typeof request.url === 'string' ? request.url : '';
    const upgradePath = rawUrl.split('?', 1)[0];
    const docsWsMatch = /^(?:\/([^/]+))?\/api\/docs-browser\/ws$/.exec(upgradePath);
    if (docsWsMatch) {
      const hostMatch = boundNetwork ? boundNetwork.matchHost(request.headers.host ?? '') : { kind: 'invalid' };
      if (!release || hostMatch.kind !== 'main') return void socket.destroy();
      void resolveAndUpgradeDocsBrowserWs({
        request, socket, head, rawSlug: docsWsMatch[1] || null, origin: boundNetwork.origin,
        isPublicReview: network.isPublicReview, projectsBySlug, syncRegistry, getOrLoadRuntime,
        engine: docsBrowserEngine, upgrades, docsBrowserWsCounts, isClosing: () => closing,
        touchGlobalActivity: (/** @type {number} */ now) => { lastActivity = now; },
      });
      return;
    }
    void handleWsUpgradeRequest({
      request,
      socket,
      head,
      boundNetwork,
      release,
      network,
      cloudConfig,
      rateLimiter,
      resolveRuntimeForProxyHost,
      resolveProxyTarget,
      proxyUpgrade,
      wsRegistry,
      upgrades,
    });
  });

  close = async () => {
    if (closing) return;
    closing = true;
    clearInterval(idleTimer);
    handleProjectRequest.dispose?.();
    await disposeQuietly(() => docsBrowserEngine?.dispose?.());
    directManager.close();
    await disposeQuietly(() => browserSttManager.cancelDownload());
    for (const rt of runtimes.values()) {
      await disposeQuietly(() => rt.close());
    }
    runtimes.clear();
    closeAllLedgers();
    frames.close();
    for (const response of proxyResponses) response.destroy();
    wsRegistry.closeAll();
    for (const socket of upgrades) socket.destroy();
    if (server.listening) {
      server.closeIdleConnections?.();
      await new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve(undefined))));
    }
    await release?.();
  };

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, network.bindHost, () => resolve(undefined));
    });
    const addr = server.address();
    const boundPort = addr && typeof addr === 'object' ? addr.port : port;
    boundNetwork = network.bind(boundPort);
    host = boundNetwork.host;
    release = lock
      ? await acquireLock(boundPort, {
          version: RUNTIME_VERSION,
          projectDir: primaryMeta?.projectDir ?? null,
          profileDir: primaryMeta?.profileDir ?? null,
          projectId: primaryMeta?.projectId ?? null,
          slug: primaryMeta?.slug ?? null,
          token: controlToken,
        }, capturedMiyooHome)
      : async () => {};
    for (const meta of projectsBySlug.values()) await reconcileProject(meta);
    const projectIdleMs = Number.isFinite(idleMs) && idleMs > 0 ? idleMs : 300000;
    const interval = Math.min(5000, Math.max(200, Math.floor(projectIdleMs / 4)));
    idleTimer = setInterval(() => {
      const now = Date.now();
      for (const [slug, rt] of runtimes) {
        const docsClients = docsBrowserWsCounts.get(slug) ?? 0;
        if (rt.events.clientCount() + docsClients === 0 && now - rt.lastActivity > projectIdleMs) {
          runtimes.delete(slug);
          void disposeQuietly(() => rt.close());
        }
      }
      if (Number.isFinite(idleMs) && idleMs > 0) {
        let totalClients = 0;
        for (const rt of runtimes.values()) totalClients += rt.events.clientCount();
        for (const count of docsBrowserWsCounts.values()) totalClients += count;
        if (totalClients === 0 && now - lastActivity > idleMs) void close();
      }
    }, interval).unref();
  } catch (error) {
    clearInterval(idleTimer);
    handleProjectRequest.dispose?.();
    await disposeQuietly(() => docsBrowserEngine?.dispose?.());
    directManager.close();
    for (const rt of runtimes.values()) {
      await disposeQuietly(() => rt.close());
    }
    runtimes.clear();
    closeAllLedgers();
    if (server.listening) server.close();
    throw error;
  }
  const finalAddr = server.address();
  return {
    server,
    directManager,
    port: finalAddr && typeof finalAddr === 'object' ? finalAddr.port : port,
    origin: boundNetwork.origin,
    slug: primaryMeta?.slug ?? null,
    projectDir: primaryMeta?.projectDir ?? null,
    profileDir: primaryMeta?.profileDir ?? null,
    projectId: primaryMeta?.projectId ?? null,
    controlToken,
    close,
  };
}

async function main() {
  ensureSafeProcessCwd();
  const dist = resolveCanvasDist() ?? '';
  await readFile(path.join(dist, 'index.html'));
  const { values } = parseArgs({
    options: {
      project: { type: 'string' },
      profile: { type: 'string' },
      port: { type: 'string' },
      'public-port': { type: 'string' },
      lock: { type: 'boolean' },
      'idle-ms': { type: 'string' },
    },
  });
  const rawPort = values.port ?? (process.env.MIYOO_PORT?.trim() ? process.env.MIYOO_PORT.trim() : undefined);
  const port = rawPort === undefined ? defaultPort : Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('端口无效');
  const publicPort = values['public-port'] !== undefined
    ? parsePublicPort(values['public-port'], '--public-port')
    : (process.env.MIYOO_PUBLIC_PORT?.trim()
      ? parsePublicPort(process.env.MIYOO_PUBLIC_PORT.trim(), 'MIYOO_PUBLIC_PORT')
      : undefined);
  const idleMs = values['idle-ms'] === undefined ? (Number(process.env.MIYOO_IDLE_MS) || 0) : Number(values['idle-ms']);
  const app = await start({
    project: values.project,
    profile: values.profile,
    port,
    ...(publicPort !== undefined ? { publicPort } : {}),
    lock: values.lock || (port > 0 && process.env.MIYOO_SERVER_MODE?.trim().toLowerCase() !== 'public-review'),
    idleMs,
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void app.close());
  console.log('画板服务 ' + app.origin);
}

if (isMainEntry(import.meta.url)) {
  main().catch(error => {
    console.error('[miyoo-server]', redactHeadersAndSecrets(error.message));
    process.exitCode = 1;
  });
}
