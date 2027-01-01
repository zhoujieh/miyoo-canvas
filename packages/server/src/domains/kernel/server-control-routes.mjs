// @ts-check
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isUserRunnableService } from '@miyoo/schema/board-subdomain';
import { enforcePublicRootAccess } from '../security-public/public-auth.mjs';
import { redactHeadersAndSecrets } from '../security-public/public-proxy-policy.mjs';
import {
  redactOutboundPayload,
  verifySameOriginAndPageToken,
} from '../security-public/security-gateway.mjs';
import { handlePatchProject } from './server-project-patch.mjs';
import { handleRegisterProject } from './server-registry.mjs';
import { buildProjectsListPayload, readJsonBodyLimited as readJsonBody } from './v14-routes.mjs';
import { EFFECTIVE_RUNTIME_VERSION } from './version.mjs';
import { createUiStaticCache } from './ui-static-cache.mjs';

/** @type {Record<string, string>} */
export const STATIC_MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
});

/** @type {import('./server-types-b.d.mts').SendFn} */
export const sendHttpResponse = (response, status, body, headers = {}) => {
  const hasContentType = Object.keys(headers).some(key => key.toLowerCase() === 'content-type');
  const nextHeaders = typeof body === 'string' && !hasContentType
    ? { 'Content-Type': 'text/plain; charset=utf-8', ...headers }
    : headers;
  response.writeHead(status, nextHeaders);
  response.end(body);
};

/** @type {import('./server-types-b.d.mts').JsonFn} */
export const sendJsonResponse = (response, status, body, headers) => sendHttpResponse(
  response,
  status,
  JSON.stringify(body),
  { 'Content-Type': 'application/json; charset=utf-8', ...headers },
);

/** @param {string} rawSources */
function formatFrameOriginMeta(rawSources) {
  const safeTokens = String(rawSources || '')
    .split(/\s+/)
    .filter(token => token && /^[A-Za-z0-9.:/*_-]+$/.test(token));
  if (!safeTokens.length) return null;
  return `<meta name="miyoo-csp-frame-origins" content="${safeTokens.join(' ')}">`;
}

/**
 * 创建画布首页 HTML 壳渲染器（注入 PageToken 与 CSP meta）
 * @param {{ dist: string, isPublicReview: boolean, send?: import('./server-types-b.d.mts').SendFn }} opts
 */
export function createCanvasShellRenderer({ dist, isPublicReview, send = sendHttpResponse }) {
  /** @param {any} response @param {{ pageToken?: string | null, sources?: string, connectSources?: string | null }} [opts] */
  return async function serveHtml(response, { pageToken = null, sources = "'none'", connectSources = null } = {}) {
    const file = path.join(dist, 'index.html');
    let body = await readFile(file);
    const frameOriginMeta = sources && sources !== "'none'" ? formatFrameOriginMeta(sources) : null;
    const metas = [
      ...(isPublicReview ? ['<meta name="miyoo-server-mode" content="public-review">'] : []),
      ...(pageToken ? [`<meta name="miyoo-page-token" content="${pageToken}">`] : []),
      ...(frameOriginMeta ? [frameOriginMeta] : []),
    ];
    if (metas.length) {
      body = Buffer.from(
        body.toString('utf8').replace(/<head>/i, `<head>\n  ${metas.join('\n  ')}`),
        'utf8',
      );
    }
    return send(response, 200, body, {
      'Content-Type': STATIC_MIME_TYPES['.html'],
      'Content-Security-Policy': "default-src 'self'; "
        + (connectSources ? `connect-src ${connectSources}; ` : '')
        + "img-src 'self' data: blob: http: https:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; frame-src "
        + sources
        + "; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    });
  };
}

/** @param {Record<string, any>} ctx */
async function handleRootStatusRequest(ctx) {
  const {
    request, response, boundNetwork, primaryMeta, getOrLoadRuntime,
    resolveEffectiveProfileDir, listProjectsPayload, getBoundPort, subprocessSupervisor, send, json,
  } = ctx;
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
    ? await primaryRt.load().catch((/** @type {any} */ error) => ({
        diagnostics: [{ level: 'error', path: '/', code: 'LOAD_ERROR', message: redactOutboundPayload(error.message) }],
      }))
    : { diagnostics: [] };
  const projects = await listProjectsPayload();
  const subprocesses = typeof subprocessSupervisor?.getSnapshot === 'function'
    ? subprocessSupervisor.getSnapshot()
    : { activeCount: 0, active: [], recentFailures: [] };
  return json(response, 200, {
    ok: true,
    version: EFFECTIVE_RUNTIME_VERSION,
    pid: process.pid,
    port: getBoundPort(),
    origin: boundNetwork.origin,
    slug: primaryMeta?.slug ?? null,
    projectDir: primaryMeta?.projectDir ?? null,
    profileDir: primaryMeta ? resolveEffectiveProfileDir(primaryMeta) ?? null : null,
    projectId: primaryMeta?.projectId ?? null,
    boardCount: data.canvas?.scenes?.length ?? 0,
    services: (data.routing?.summary?.services ?? []).filter(isUserRunnableService),
    diagnostics: redactOutboundPayload(data.diagnostics ?? []),
    projects,
    subprocesses,
  });
}

/** @param {Record<string, any>} ctx */
async function handleEnvironmentDoctorRequest(ctx) {
  const {
    request, response, rawSearch, boundNetwork, network, controlToken, validControlToken,
    primaryMeta, send, json,
  } = ctx;
  if (network.isPublicReview) {
    return json(response, 403, { ok: false, code: 'PUBLIC_ROUTE_FORBIDDEN', message: '公网评审模式禁止访问该接口' });
  }
  if (request.method !== 'GET') return send(response, 405, '请求方法不受支持', { Allow: 'GET' });
  const hasControlToken = request.headers.origin === undefined
    && request.headers['sec-fetch-site'] === undefined
    && validControlToken(request.headers['x-miyoo-control-token'], controlToken);
  if (!hasControlToken) {
    const originErr = verifySameOriginAndPageToken(request, boundNetwork.origin, {
      allowFetchSiteNone: true,
      crossSiteMessage: '禁止跨站访问环境体检接口',
    });
    if (originErr) return json(response, originErr.status, originErr.body);
  }
  const queryProjectDir = rawSearch ? new URLSearchParams(rawSearch).get('projectDir') : null;
  const projectDir = (typeof queryProjectDir === 'string' && queryProjectDir.trim())
    ? queryProjectDir.trim()
    : (primaryMeta?.projectDir ?? null);
  const { diagnoseSurfaceEnvironment } = await import('../surfaces/surface-doctor.mjs');
  const report = await diagnoseSurfaceEnvironment({ projectDir: projectDir ?? undefined });
  return json(response, 200, {
    ok: true,
    checkedAt: Date.now(),
    projectName: projectDir ? path.basename(projectDir) : null,
    surfaces: report.surfaces,
    autoActions: report.autoActions,
    consentActions: report.consentActions,
    manualGuides: report.manualGuides,
    redLines: report.redLines.rules,
  });
}

/** @param {string} normalizedControlPath @param {Record<string, any>} ctx */
async function tryHandleControlApiRoute(normalizedControlPath, ctx) {
  const {
    request, response, rawSearch, boundNetwork, network, lock, controlToken, validControlToken,
    capturedMiyooHome, primaryMeta, registry, listProjectsPayload, getBoundPort,
    subprocessSupervisor, requestClose, send, json,
  } = ctx;
  const {
    projectsBySlug, resolveEffectiveProfileDir, reconcileProject,
    registerMeta, syncRegistry, getOrLoadRuntime,
  } = registry;

  if (normalizedControlPath === '/api/status') {
    await handleRootStatusRequest({
      request, response, boundNetwork, primaryMeta, getOrLoadRuntime,
      resolveEffectiveProfileDir, listProjectsPayload, getBoundPort, subprocessSupervisor, send, json,
    });
    return true;
  }
  if (normalizedControlPath === '/api/environment') {
    await handleEnvironmentDoctorRequest({
      request, response, rawSearch, boundNetwork, network, controlToken, validControlToken,
      primaryMeta, send, json,
    });
    return true;
  }
  if (normalizedControlPath === '/api/shutdown') {
    if (request.method !== 'POST') {
      send(response, 405, '请求方法不受支持', { Allow: 'POST' });
      return true;
    }
    if (request.headers.origin !== undefined || request.headers['sec-fetch-site'] !== undefined) {
      json(response, 403, { message: '禁止浏览器来源调用关闭接口' });
      return true;
    }
    if (!validControlToken(request.headers['x-miyoo-control-token'], controlToken)) {
      json(response, 403, { message: '控制令牌无效' });
      return true;
    }
    response.once('finish', () => { void requestClose(); });
    json(response, 200, { ok: true, pid: process.pid });
    return true;
  }
  if (normalizedControlPath === '/api/projects') {
    if (request.method !== 'GET') {
      send(response, 405, '请求方法不受支持', { Allow: 'GET' });
      return true;
    }
    const originErr = verifySameOriginAndPageToken(request, boundNetwork.origin, {
      allowFetchSiteNone: true,
      crossSiteMessage: '禁止跨站访问项目列表接口',
    });
    if (originErr) {
      json(response, originErr.status, originErr.body);
      return true;
    }
    json(response, 200, { ok: true, projects: await listProjectsPayload() });
    return true;
  }
  if (normalizedControlPath === '/api/projects/register') {
    await handleRegisterProject({
      request, response, send, json, readJsonBody,
      lock, controlToken, validControlToken,
      boundPort: getBoundPort(), capturedMiyooHome, runtimeVersion: EFFECTIVE_RUNTIME_VERSION,
      primaryMeta, projectsBySlug, syncRegistry, registerMeta, reconcileProject,
    });
    return true;
  }
  const projectItemMatch = /^\/api\/projects\/([^/]+)$/.exec(normalizedControlPath);
  if (projectItemMatch) {
    await handlePatchProject({
      request, response, send, json, readJsonBody,
      slug: projectItemMatch[1], origin: boundNetwork.origin,
      isPublicReview: network.isPublicReview, capturedMiyooHome,
      projectsBySlug, syncRegistry, listProjectsPayload,
    });
    return true;
  }
  return false;
}

/** @param {Record<string, any>} ctx */
async function dispatchMainHostRoute(ctx) {
  const {
    request, response, pathname, rawSearch, boundNetwork, network, dist, lock,
    controlToken, validControlToken, capturedMiyooHome, primaryMeta, registry,
    publicAdminHandler, handleProjectRequest, serveHtml, listProjectsPayload,
    getBoundPort, subprocessSupervisor, touchActivity, requestClose, uiStaticCache, send, json,
  } = ctx;
  const { projectsBySlug, syncRegistry, getVisibleMetas } = registry;

  if (network.isPublicReview && publicAdminHandler.canHandle(pathname)) {
    if (await publicAdminHandler.handle(request, response, pathname)) return;
  }
  if (network.isPublicReview && enforcePublicRootAccess({ request, response, pathname, send, json })) return;

  const normalizedControlPath = pathname.startsWith('/__miyoo__/')
    ? `/api/${pathname.slice('/__miyoo__/'.length)}`
    : pathname;

  if (await tryHandleControlApiRoute(normalizedControlPath, {
    request, response, rawSearch, boundNetwork, network, lock, controlToken, validControlToken,
    capturedMiyooHome, primaryMeta, registry, listProjectsPayload, getBoundPort,
    subprocessSupervisor, requestClose, send, json,
  })) {
    return;
  }

  touchActivity();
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
    return serveHtml(response);
  }
  if (pathname.startsWith('/api/') || pathname.startsWith('/__miyoo__/')) {
    return json(response, 404, {
      ok: false,
      code: 'LEGACY_CLIENT',
      message: '画布已升级为多项目按短名分路径（/<slug>/api/...），请升级插件并刷新页面',
    });
  }
  if (/^\/ui\/[\w.-]+\.(?:js|css|svg|png|woff2?|ttf)$/.test(pathname)) {
    if (request.method !== 'GET') return send(response, 405, '请求方法不受支持', { Allow: 'GET' });
    const filename = pathname.slice(4);
    const file = path.join(dist, filename);
    const workerExtra = !network.isPublicReview && pathname === '/ui/voice-stt-worker.js'
      ? " script-src 'self' 'wasm-unsafe-eval';"
      : '';
    return uiStaticCache.serveUiAsset({
      request,
      response,
      filePath: file,
      filename,
      mimeType: STATIC_MIME_TYPES[path.extname(file)],
      csp: `default-src 'self';${workerExtra} img-src 'self' data: blob: http: https:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; frame-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`,
      send,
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
    return handleProjectRequest(request, response, meta, subpath, rawSearch);
  }
  return send(response, 404, '路径不存在');
}

/**
 * 创建主域名全局控制面（`/__miyoo__/*`、`/api/status`、`/api/shutdown`、`/api/projects*`、`/ui/*`）与多项目分发入口
 * @param {Record<string, any>} deps
 */
export function createServerControlRouteHandler(deps) {
  const {
    network, dist, lock, controlToken, validControlToken, capturedMiyooHome,
    primaryMeta, registry, frames, boardCountCache, subprocessSupervisor, publicAdminHandler,
    handleProjectRequest, proxyDispatcher, serveHtml,
    getBoundNetwork, getHost, getBoundPort, getRelease, touchActivity, requestClose,
    send = sendHttpResponse, json = sendJsonResponse,
  } = deps;

  const uiStaticCache = createUiStaticCache();

  const listProjectsPayload = () => buildProjectsListPayload({
    syncRegistry: registry.syncRegistry,
    getVisibleMetas: registry.getVisibleMetas,
    runtimes: registry.runtimes,
    isPublicReview: network.isPublicReview,
    boardCountCache,
  });

  /** @param {any} request @param {any} response */
  return async function handleServerHttpRequest(request, response) {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cache-Control', 'no-store');
    const boundNetwork = getBoundNetwork();
    const host = getHost();
    const reqHost = request.headers.host ?? '';
    const hostMatch = boundNetwork ? boundNetwork.matchHost(reqHost) : { kind: 'invalid' };
    const isMainHost = hostMatch.kind === 'main';
    if (!host || hostMatch.kind === 'invalid') {
      return send(response, 421, boundNetwork ? `Host 不匹配，请使用 ${boundNetwork.origin}` : 'Host 不匹配');
    }
    if (!getRelease()) return send(response, 503, '服务正在启动');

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
      if (network.isPublicReview) {
        return json(response, 403, { ok: false, code: 'PUBLIC_ROUTE_FORBIDDEN', message: '公网评审模式禁止访问该接口' });
      }
      return send(response, frames.bind(request, boundNetwork.origin));
    }

    if (!isMainHost) {
      return proxyDispatcher.dispatchProxyHttpRequest({ request, response, hostMatch, pathname, reqUrl });
    }

    try {
      return await dispatchMainHostRoute({
        request, response, pathname, rawSearch, boundNetwork, network, dist, lock,
        controlToken, validControlToken, capturedMiyooHome, primaryMeta, registry,
        publicAdminHandler, handleProjectRequest, serveHtml, listProjectsPayload,
        getBoundPort, subprocessSupervisor, touchActivity, requestClose, uiStaticCache, send, json,
      });
    } catch (error) {
      const err = /** @type {any} */ (error);
      if (response.headersSent) return response.destroy();
      if (err?.status === 413) return json(response, 413, { message: err.message }, { Connection: 'close' });
      if (err?.code === 'ENOENT') return send(response, 404, '文件不存在');
      console.error('[miyoo-server]', redactHeadersAndSecrets(err?.message ?? String(error)));
      return send(response, 500, '文件操作失败');
    }
  };
}
