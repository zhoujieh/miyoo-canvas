// @ts-check
import { createHash } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { lookup } from 'node:dns';
import { Readable, promises as streamPromises } from 'node:stream';
import { resolveProxyBoardContext } from './proxy-board-context.mjs';
import { decompressResponseBody, lookupLoopback } from '../kernel/loopback-http.mjs';
import { validPreviewId } from '../kernel/previews.mjs';
import { isValidSlug } from '../kernel/project-location.mjs';
import { summarizeIdentities } from '../security-public/identities.mjs';
import { flatServiceSubdomainLabel } from '@miyoo/schema/board-subdomain';
import { isValidServiceEntryPath, isValidServiceEnv } from '@miyoo/schema/service-login';
import { isLiveWebLikeSource } from '@miyoo/schema/surface-model';
import {
  appContainerStorageIsolationKeys, applyContainerResponseCookieIsolation, bindPath, bridgePath, containerPayload, detectViewportFitFromHtml,
  directive,
  finishFrame,
  injectBridge,
  policies,
  serveScript, stripContainerCookiesForNonAppRequest,
} from './proxy-html-inject.mjs';
import { sendProxyFailure } from './proxy-error-page.mjs';
import {
  applyIdentityToUpstreamHeaders,
  applyPostUpstreamMock,
  buildBoardSubdomainIndex,
  buildFlatBoardSubdomainIndex,
  collectBoardProxyOrigins,
  handlePreUpstreamMock,
  resetMockHitsOnHtmlNavigation,
  resolveBoardSubdomainTarget,
  tapTrafficResponse,
} from './proxy-scenarios.mjs';
import { rewriteSafeAreaCss, rewriteSafeAreaHtml } from './safe-area-rewrite.mjs';
import { allowsUpstreamWrite, lookupPublicOnly, parseControlledRemoteTarget } from '../security-public/cloud-config.mjs';
import { filterUpstreamSetCookies, rejectUpgradeSocket, stripInternalCookiesFromHeaders } from '../security-public/public-auth.mjs';
import {
  buildSafeAreaCssCacheKey, createSafeAreaCssCache, formatSafeAreaKey, isHashedImmutableStaticPath, isHmrPath,
  isStaticCacheablePath, mergeBuiltinFramesServices, mergeResponseVary, mergeVaryHeader, normalizeUpstreamIfNoneMatch,
  resolveSafeAreaCssCache, sendSafeAreaCssResponse, serveStaticUpstream, staticCacheControlFor, streamProxyStaticResponse,
} from './static-upstream.mjs';
import { AUTH_STATE_PATH, buildServiceLoginSummary, handleAuthStateRequest, isVisitorAuthCapableService, notifyProxyAuthChanged } from './proxy-auth-state.mjs';

export { containerPayload, createSafeAreaCssCache, isHashedImmutableStaticPath, isStaticCacheablePath, mergeVaryHeader, resolveProxyBoardContext, rewriteSafeAreaCss, rewriteSafeAreaHtml };

export const DEFAULT_UPSTREAM_FIRST_BYTE_TIMEOUT_MS = 30_000;
const maxRewriteBytes = 5 * 1024 * 1024;
const safeMethods = ['GET', 'HEAD', 'OPTIONS'];
const loopbackHosts = new Set(['127.0.0.1', 'localhost', '[::1]']);
const hopHeaders = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'];

/** @param {any} upstream @param {any} response @param {number} timeoutMs */
function bindUpstreamFirstByteTimeout(upstream, response, timeoutMs) {
  if (!(timeoutMs > 0)) return { onResponse() {}, clear() {} };
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = setTimeout(() => {
    timer = null;
    upstream.destroy(Object.assign(new Error(`上游服务首包响应超时（${timeoutMs}ms）`), { code: 'ETIMEDOUT', statusCode: 504 }));
  }, timeoutMs);
  timer.unref?.();
  const clear = () => { if (timer !== null) { clearTimeout(timer); timer = null; } };
  upstream.once('error', clear);
  upstream.once('close', clear);
  response.once('close', clear);
  return {
    /** @param {any} result @param {boolean} isEventStream @param {boolean} noBody */
    onResponse(result, isEventStream, noBody) {
      if (isEventStream || noBody) { clear(); return; }
      result.once('data', clear);
      result.once('end', clear);
      result.once('close', clear);
    },
    clear,
  };
}

/** @param {string} value */
function loopbackOrigin(value) {
  const url = URL.parse(value);
  return url && ['http:', 'https:'].includes(url.protocol) && url.origin === value && loopbackHosts.has(url.hostname)
    ? url : null;
}

/** @param {any[]} services */
export function serviceDiagnostics(services) {
  const seen = new Map();
  const diagnostics = [];
  for (const [index, service] of services.entries()) {
    const base = '/profile.json/services/' + index;
    const sources = [[service.origin, base + '/origin'],
      ...(service.aliases ?? []).map(/** @param {string} alias @param {number} i */ (alias, i) => [alias, base + '/aliases/' + i])];
    for (const [source, path] of sources) {
      if (seen.has(source) && seen.get(source) !== index) {
        diagnostics.push({ level: 'error', path, code: 'SERVICE_ORIGIN_OVERLAP', message: '多个服务登记了相同的来源' });
      }
      seen.set(source, index);
    }
  }
  return diagnostics;
}

/**
 * @param {any} profile
 * @param {string} host
 * @param {any[]} [previews]
 * @param {string} [projectSlug]
 * @param {Record<string, any>} [scenarioContext]
 */
export function proxyRuntime(profile, host, previews = [], projectSlug, scenarioContext = {}) {
  const services = new Map();
  const protocol = scenarioContext.publicProtocol === 'https' ? 'https' : 'http';
  const flatSubdomains = Boolean(scenarioContext.flatSubdomains);
  const canvasOrigin = `${protocol}://${host}`;
  const resolvedSlug = typeof projectSlug === 'string' && isValidSlug(projectSlug)
    ? projectSlug
    : (isValidSlug(profile?.slug) ? profile.slug : (isValidSlug(profile?.id) ? profile.id : null));
  const canvasHostname = URL.parse(`${protocol}://${host}`)?.hostname ?? String(host ?? '').split(':')[0];
  const projectCookieDomain = flatSubdomains ? null : (resolvedSlug && canvasHostname ? `${resolvedSlug}.${canvasHostname}` : null);
  for (const service of mergeBuiltinFramesServices(profile?.services, scenarioContext.descDir)) {
    if (!resolvedSlug) continue;
    const prefix = flatSubdomains ? flatServiceSubdomainLabel(service.id, resolvedSlug) : `${service.id}.${resolvedSlug}`;
    if (!prefix) continue;
    const proxyHost = `${prefix}.${host}`;
    const shareCookies = !flatSubdomains && !service.builtin && service.shareCookies !== false;
    const cookieDomain = service.proxy === false || !shareCookies ? null : projectCookieDomain;
    services.set(proxyHost, {
      ...service,
      shareCookies,
      cookieDomain,
      secureCookie: protocol === 'https',
      proxyOrigin: service.proxy === false ? null : `${protocol}://${proxyHost}`,
    });
  }
  const policy = profile?.policy;
  const activePreviews = Array.isArray(previews) ? previews.map(preview => ({ ...preview })) : [];
  const boardsBySubdomain = buildBoardSubdomainIndex(scenarioContext.scenes);
  const flatBoardsByLabel = flatSubdomains ? buildFlatBoardSubdomainIndex(scenarioContext.scenes, services, resolvedSlug) : new Map();
  const mocks = scenarioContext.mocks instanceof Map ? scenarioContext.mocks : new Map();
  const mockSummaries = Array.isArray(scenarioContext.mockSummaries) ? scenarioContext.mockSummaries : [];
  const profileIdentities = profile?.identities && typeof profile.identities === 'object' ? profile.identities : {};
  const identitySummaries = summarizeIdentities(scenarioContext.identities, profileIdentities, scenarioContext.isPublicReview ? { publicSafe: true, hmacKey: scenarioContext.identityHmacKey ?? null } : undefined);
  return {
    services, policy, canvasOrigin, canvasHost: host, protocol, flatSubdomains, projectSlug: resolvedSlug, projectCookieDomain,
    previews: activePreviews,
    boardsBySubdomain,
    flatBoardsByLabel,
    mocks,
    profileIdentities,
    summary: {
      id: profile?.id ?? null,
      slug: resolvedSlug,
      services: [...services.values()].map(service => ({
        id: service.id, proxy: service.proxy !== false, proxyOrigin: service.proxyOrigin, ...(service.builtin ? { builtin: true } : {}),
        ...(service.proxy === false && { origin: service.origin }),
        ...(typeof service.label === 'string' && { label: service.label }),
        ...(isValidServiceEntryPath(service.entryPath) ? { entryPath: service.entryPath } : {}),
        ...(isValidServiceEnv(service.env) ? { env: service.env } : {}),
        ...buildServiceLoginSummary(service),
        visitorAuthCapable: isVisitorAuthCapableService(service),
        originAgentCluster: service.originAgentCluster !== false,
        safeAreaRewrite: service.safeAreaRewrite !== false,
        ...(service.safeAreaMode && ['auto', 'inset', 'cover'].includes(service.safeAreaMode) ? { safeAreaMode: service.safeAreaMode } : {}),
        shareCookies: service.shareCookies,
        container: service.container && typeof service.container === 'object'
          ? {
            kind: service.container.kind === 'app' ? 'app' : 'browser',
            label: typeof service.container.label === 'string' ? service.container.label : undefined,
            ...(service.container.match === 'explicit-app' ? { match: 'explicit-app' } : {}),
            fullscreenParam: typeof service.container.fullscreen?.param === 'string' ? service.container.fullscreen.param : undefined,
            clientType: typeof service.container.defaults?.clientType === 'string' ? service.container.defaults.clientType : undefined,
            version: typeof service.container.defaults?.version === 'string' ? service.container.defaults.version : undefined,
          } : null,
        themeVia: ['query', 'bridge', 'color-scheme'].includes(service.themeVia) ? service.themeVia : null,
        themeParam: service.themeParam,
        configHash: createHash('sha256').update(JSON.stringify({
          id: service.id, origin: service.origin, proxy: service.proxy !== false,
          label: service.label ?? null, aliases: service.aliases ?? null,
          entryPath: isValidServiceEntryPath(service.entryPath) ? service.entryPath : null,
          env: isValidServiceEnv(service.env) ? service.env : null,
          loginPath: service.loginPath ?? null, loggedInCookie: service.loggedInCookie ?? null,
          originAgentCluster: service.originAgentCluster !== false,
          safeAreaRewrite: service.safeAreaRewrite !== false, safeAreaMode: service.safeAreaMode ?? null,
          shareCookies: service.shareCookies, container: service.container ?? null,
          themeVia: service.themeVia ?? null, themeParam: service.themeParam ?? null,
        })).digest('hex').slice(0, 16),
      })),
      previews: activePreviews,
      identities: identitySummaries,
      mocks: mockSummaries,
      policy: { liveBudget: policy?.liveBudget ?? {} },
    },
  };
}

/**
 * @param {any} routing
 * @param {string} reqHost
 * @param {any[]} [previews]
 */
function resolveBaseProxyTarget(routing, reqHost, previews = routing?.previews ?? []) {
  if (!routing || typeof reqHost !== 'string') return { kind: 'invalid' };
  const main = routing.services.get(reqHost);
  if (main) return { kind: 'main', service: main };
  const dot = reqHost.indexOf('.');
  if (dot > 0) {
    const previewId = reqHost.slice(0, dot);
    const baseHost = reqHost.slice(dot + 1);
    const baseService = routing.services.get(baseHost);
    if (validPreviewId(previewId) && baseService && baseService.proxy !== false) {
      const expectedProxyOrigin = `${routing.protocol === 'https' ? 'https' : 'http'}://${reqHost}`;
      const now = Date.now();
      const preview = (previews ?? []).find(/** @param {any} item */ item =>
        item.previewId === previewId &&
        item.serviceId === baseService.id &&
        item.proxyOrigin === expectedProxyOrigin &&
        item.expiresAt > now);
      if (!preview) return { kind: 'preview-offline', previewId, baseService };
      return {
        kind: 'preview', preview,
        service: { ...baseService, origin: preview.origin, aliases: [], proxyOrigin: preview.proxyOrigin },
      };
    }
  }
  return { kind: 'invalid' };
}

/**
 * @param {any} routing
 * @param {string} reqHost
 * @param {any[]} [previews]
 * @returns {any}
 */
export function resolveProxyTarget(routing, reqHost, previews = routing?.previews ?? []) {
  const boardTarget = resolveBoardSubdomainTarget(routing, reqHost, previews, resolveBaseProxyTarget);
  if (boardTarget) return boardTarget;
  return resolveBaseProxyTarget(routing, reqHost, previews);
}

/**
 * @param {any} data
 * @param {any} runtime
 * @param {any[]} [previews]
 */
export function frameSources(data, runtime, previews = runtime.previews ?? runtime.summary?.previews ?? []) {
  /** @type {Set<string>} */
  const origins = new Set();
  const direct = new Map(runtime.summary.services.filter(/** @param {any} service */ service => !service.proxy).map(/** @param {any} service */ service => [service.id, service.origin]));
  for (const service of runtime.services.values()) if (service.proxyOrigin) origins.add(service.proxyOrigin);
  for (const preview of previews ?? []) if (preview?.proxyOrigin) origins.add(preview.proxyOrigin);
  for (const boardOrigin of collectBoardProxyOrigins(data.view?.scenes, runtime.services, previews)) {
    origins.add(boardOrigin);
  }
  for (const board of data.view?.scenes ?? []) {
    if (!isLiveWebLikeSource(board.source)) continue;
    const origin = board.source.url ? new URL(board.source.url).origin : direct.get(board.source.service);
    if (origin) origins.add(origin);
  }
  // CSP 精确端口 80/443 即使被 URL 规范化也要显式列出。
  return [...origins].map(origin => {
    const url = new URL(origin);
    return url.protocol + '//' + url.hostname + ':' + (url.port || (url.protocol === 'https:' ? '443' : '80'));
  }).join(' ') || "'none'";
}

/** @param {Record<string, any>} headers */
function cleanHeaders(headers) {
  /** @type {Record<string, any>} */
  const result = { ...headers };
  const connection = String(headers.connection ?? '').split(',').map(value => value.trim().toLowerCase());
  for (const name of [...hopHeaders, ...connection]) delete result[name];
  return result;
}

/** @param {string} rawQuery @param {string} name */
export function stripQueryParamRaw(rawQuery, name) {
  const qIndex = rawQuery?.indexOf('?') ?? -1;
  if (qIndex < 0) return rawQuery;
  const prefix = rawQuery.slice(0, qIndex);
  const kept = rawQuery.slice(qIndex + 1).split('&').filter(part => {
    const eq = part.indexOf('=');
    const key = eq >= 0 ? part.slice(0, eq) : part;
    try { return decodeURIComponent(key) !== name; } catch { return key !== name; }
  });
  return kept.length ? prefix + '?' + kept.join('&') : prefix;
}

/**
 * @param {any} request
 * @param {any} service
 * @param {any} target
 * @param {boolean} upgrade
 * @param {any} [options]
 * @param {any} [identitySession]
 * @param {any} [cookieHooks]
 */
function upstreamHeaders(request, service, target, upgrade, options = {}, identitySession = null, cookieHooks = null) {
  const { disableConditional = false, allowCompression = false } = typeof options === 'boolean'
    ? { disableConditional: options, allowCompression: false }
    : (options ?? {});
  const source = service.proxyOrigin;
  const headers = cleanHeaders(request.headers);
  for (const name of Object.keys(headers)) {
    if (name === 'forwarded' || name.startsWith('x-forwarded-')) delete headers[name];
  }
  headers.host = target.host;
  if (!allowCompression) {
    headers['accept-encoding'] = 'identity';
  }
  if (disableConditional) {
    delete headers['if-none-match'];
    delete headers['if-modified-since'];
  } else if (typeof headers['if-none-match'] === 'string') {
    headers['if-none-match'] = normalizeUpstreamIfNoneMatch(headers['if-none-match']);
  }
  if (!upgrade && !headers['content-length'] && request.headers['transfer-encoding']?.toLowerCase() === 'chunked') {
    headers['transfer-encoding'] = 'chunked';
  }
  if (headers.origin === source) headers.origin = target.origin;
  if (typeof headers.referer === 'string') {
    const referer = URL.parse(headers.referer);
    if (referer && referer.origin === source) {
      headers.referer = target.origin + referer.pathname + stripQueryParamRaw(referer.search, '__miyoo_board') + referer.hash;
    }
  }
  stripInternalCookiesFromHeaders(headers); stripContainerCookiesForNonAppRequest(headers, request, service);
  if (upgrade) { headers.connection = 'Upgrade'; headers.upgrade = 'websocket'; }
  applyIdentityToUpstreamHeaders(headers, identitySession, service, cookieHooks); stripInternalCookiesFromHeaders(headers); stripContainerCookiesForNonAppRequest(headers, request, service); return headers;
}

/** @param {any} request @param {any} service */
function allowsWrite(request, service) {
  if (request.headers.origin !== service.proxyOrigin) return false;
  const fetchSite = request.headers['sec-fetch-site'];
  return fetchSite === undefined || fetchSite === 'same-origin';
}

/**
 * @param {string} cookie
 * @param {string | null | undefined} cookieDomain
 * @param {{ secure?: boolean }} [options]
 */
export function rewriteSetCookie(cookie, cookieDomain, { secure = false } = {}) {
  if (typeof cookie !== 'string') return cookie;
  const parts = cookie.split(';');
  const nameValue = parts[0];
  const isHostPrefix = /^__host-/i.test(nameValue.trimStart());
  const kept = [];
  let hasDomain = false;
  let hasSecure = false;
  let insertAt = -1;
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i];
    const eq = part.indexOf('=');
    const key = (eq >= 0 ? part.slice(0, eq) : part).trim().toLowerCase();
    if (key === 'domain') {
      const rawVal = eq >= 0 ? part.slice(eq + 1).trim().replace(/^"(.*)"$/, '$1').trim() : '';
      if (rawVal) {
        if (!hasDomain) insertAt = kept.length;
        hasDomain = true;
      }
      continue;
    }
    if (key === 'secure') hasSecure = true;
    kept.push(part);
  }
  if (hasDomain && cookieDomain && !isHostPrefix) {
    kept.splice(insertAt, 0, ' Domain=' + cookieDomain);
  }
  if (secure && !hasSecure) kept.push(' Secure');
  return [nameValue, ...kept].join(';');
}

/**
 * @param {any} response
 * @param {any} target
 * @param {string} path
 * @param {any} service
 * @param {any} policy
 * @param {any} [filterSetCookies]
 */
function responseHeaders(response, target, path, service, policy, filterSetCookies = null) {
  const headers = cleanHeaders(response.headers);
  const removeFrame = policy?.stripFrameHeaders !== false;
  if (removeFrame) delete headers['x-frame-options'];
  for (const name of ['content-security-policy', 'content-security-policy-report-only']) {
    if (!headers[name]) continue;
    const next = policies(headers[name]).map(items => items.filter(item =>
      !(removeFrame && directive(item) === 'frame-ancestors') &&
      !(policy?.stripCspSandbox === true && directive(item) === 'sandbox')))
      .filter(items => items.length).map(items => items.join('; '));
    if (next.length) headers[name] = next.join(', ');
    else delete headers[name];
  }
  if (service.originAgentCluster !== false) headers['origin-agent-cluster'] = '?1';
  else delete headers['origin-agent-cluster'];
  if (headers.location) {
    const location = URL.parse(headers.location, target.origin + path);
    if (location && !location.username && !location.password &&
        [target.origin, ...(service.aliases ?? [])].includes(location.origin)) {
      headers.location = service.proxyOrigin + location.pathname + location.search + location.hash;
    }
  }
  if (headers['set-cookie']) {
    const raw = Array.isArray(headers['set-cookie']) ? headers['set-cookie'] : [headers['set-cookie']];
    const next = filterSetCookies ? filterSetCookies(raw, rewriteSetCookie) : filterUpstreamSetCookies(raw).map(cookie => rewriteSetCookie(cookie, service.cookieDomain, { secure: Boolean(service.secureCookie) }));
    if (next.length) headers['set-cookie'] = next; else delete headers['set-cookie'];
  }
  return headers;
}

/** @param {any} request @param {any} target @param {any} service @param {string} [path] @param {boolean} [upgrade] @param {any} [options] @param {any} [identitySession] @param {any} [cookieHooks] */
function upstreamRequest(request, target, service, path = request.url, upgrade = false, options = {}, identitySession = null, cookieHooks = null) {
  const transport = target.protocol === 'https:' ? https : http;
  const lookupFn = service.upstreamType === 'remote' ? (service.allowPrivateTarget ? lookup : lookupPublicOnly) : lookupLoopback;
  return transport.request(target, {
    path, method: request.method, lookup: /** @type {import('node:net').LookupFunction} */ (lookupFn),
    headers: upstreamHeaders(request, service, target, upgrade, options, identitySession, cookieHooks),
  });
}

/** @param {any} service @returns {any} */
function targetFor(service) {
  if (!service?.proxyOrigin) return null;
  if (service.upstreamType === 'static') return { static: true };
  if (service.upstreamType === 'remote') return parseControlledRemoteTarget(service.origin, { allowPrivateTarget: Boolean(service.allowPrivateTarget) });
  return loopbackOrigin(service.origin);
}

/** @param {string | undefined | null} url */
function requestPath(url) {
  return url?.startsWith('/') && !url.startsWith('//') && !/[\\#]/.test(url) ? url.split('?')[0] : null;
}

/** @param {Buffer} buffer @param {string} encoding */
function decompressBody(buffer, encoding) {
  return decompressResponseBody(buffer, encoding, /** @type {any} */ ({ maxOutputLength: maxRewriteBytes, onUnknown: 'null' }));
}

/**
 * @param {any} request
 * @param {any} response
 * @param {any} service
 * @param {any} runtime
 * @param {Record<string, any>} [boardContext]
 */
export function proxyRequest(request, response, service, runtime, boardContext = {}) {
  if (response.destroyed) return;
  const target = targetFor(service);
  if (!target) return response.writeHead(421).end('Host 不匹配');
  const pathname = requestPath(request.url);
  if (!pathname) return response.writeHead(400).end('代理路径无效');
  if (pathname === AUTH_STATE_PATH) return handleAuthStateRequest(request, response, service, runtime, boardContext);
  if (pathname === bridgePath || pathname === bindPath) {
    return serveScript(request, response, pathname, service, boardContext).catch(() => {
      if (!response.destroyed) response.writeHead(500).end();
    });
  }
  const readOnly = safeMethods.includes(request.method);
  if (!readOnly && !allowsWrite(request, service)) {
    return response.writeHead(403).end('禁止跨站写请求');
  }
  const rawQuery = request.url.slice(pathname.length);
  const cleanQuery = stripQueryParamRaw(rawQuery, '__miyoo_board');
  const upstreamPath = pathname + cleanQuery;
  const isPc = Boolean(boardContext.isPc);
  const rewriteEnabled = service.safeAreaRewrite !== false && !isPc;
  const safeArea = boardContext.safeArea ?? { top: 0, right: 0, bottom: 0, left: 0 };
  /** @param {any} [err] */
  const fail = err => sendProxyFailure({ err, request, response, service, target, upstreamPath, runtime, boardContext, safeArea, isPc, rewriteEnabled, injectBridge });
  const isGetOrHead = request.method === 'GET' || request.method === 'HEAD';
  const fetchDest = request.headers['sec-fetch-dest'] ?? '';
  const isDocumentOrStyleDest = fetchDest === 'document' || fetchDest === 'iframe' || (rewriteEnabled && fetchDest === 'style');
  /** @param {any} [matchedRule] @param {string | null} [mockTag] */
  const forwardToUpstream = (matchedRule = null, mockTag = null) => {
    if (response.destroyed) return;
    const writeGate = readOnly ? null : (boardContext.checkWriteGate?.(pathname) ?? (allowsUpstreamWrite(service, pathname) ? null : { status: 403, code: 'UPSTREAM_WRITE_BLOCKED', message: '公网评审模式禁止向远程上游发送写请求' }));
    if (writeGate) {
      response.writeHead(writeGate.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify({ ok: false, code: writeGate.code, message: writeGate.message }));
      request.resume(); return;
    }
    if (target.static) {
      void serveStaticUpstream(request, response, service, runtime, boardContext, {
        injectBridge, containerPayload, rewriteSafeAreaHtml, rewriteSafeAreaCss, finishFrame, resetMockHitsOnHtmlNavigation, allowStaticCache: !matchedRule,
      }).catch(fail);
      return;
    }
    const isPatchRule = matchedRule?.mode === 'patch';
    const bypassStaticCache = Boolean(boardContext.bypassStaticCache);
    const allowStaticCacheRequest = !bypassStaticCache && isGetOrHead && !matchedRule && !isDocumentOrStyleDest && isStaticCacheablePath(pathname, { rewriteCss: rewriteEnabled });
    const cookieHooks = (boardContext.observeMainRequestCookie || boardContext.mergeInheritedCookies) ? boardContext : null;
    const rawFirstByteMs = boardContext.firstByteTimeoutMs ?? service.firstByteTimeoutMs ?? runtime?.policy?.firstByteTimeoutMs;
    const firstByteMs = Number.isFinite(rawFirstByteMs) && rawFirstByteMs >= 0 ? Number(rawFirstByteMs) : DEFAULT_UPSTREAM_FIRST_BYTE_TIMEOUT_MS;
    const upstream = upstreamRequest(request, target, service, upstreamPath, false, { disableConditional: !allowStaticCacheRequest, allowCompression: allowStaticCacheRequest }, boardContext.identitySession, cookieHooks);
    const firstByteGuard = bindUpstreamFirstByteTimeout(upstream, response, firstByteMs);
    upstream.on('error', fail);
    upstream.on('upgrade', (_response, socket) => { firstByteGuard.clear(); socket.destroy(); fail(); });
    response.on('close', () => upstream.destroy());
    request.on('error', () => upstream.destroy());
    upstream.on('response', async result => {
      try {
        const status = result.statusCode ?? 502;
        const upstreamEtag = typeof result.headers.etag === 'string' ? result.headers.etag.trim() : '';
        const observedCookieChange = result.headers['set-cookie']?.length ? (boardContext.recordSetCookies?.(result.headers['set-cookie']) ?? null) : null;
        const headers = responseHeaders(result, target, upstreamPath, service, runtime.policy, boardContext.filterSetCookies);
        applyContainerResponseCookieIsolation(headers, request, service); notifyProxyAuthChanged({ request, responseHeaders: headers, service, runtime, boardContext, observedChanged: observedCookieChange });
        if (mockTag && matchedRule?.mode === 'fault') headers['x-miyoo-mock'] = mockTag;
        const contentType = headers['content-type'] ?? '';
        const isHtml = /^text\/html(?:\s*;|$)/i.test(contentType);
        const isCss = /^text\/css(?:\s*;|$)/i.test(contentType);
        const isJson = /^(?:application\/(?:[a-z0-9.+-]+\+)?json|text\/json)(?:\s*;|$)/i.test(contentType);
        const isNonStaticJson = isJson && !/\.map$/i.test(pathname);
        const isEventStream = /^text\/event-stream(?:\s*;|$)/i.test(contentType);
        firstByteGuard.onResponse(result, isEventStream, request.method === 'HEAD' || [204, 205, 304].includes(status) || Number(result.headers['content-length']) === 0);
        const allowStaticCacheResponse = allowStaticCacheRequest &&
          (status === 200 || status === 304) &&
          !isHtml && !isNonStaticJson && !isEventStream &&
          !(isCss && rewriteEnabled) &&
          !headers['set-cookie']?.length;
        const allowRewrittenCssCache = !bypassStaticCache && isGetOrHead && !matchedRule && !isHmrPath(pathname) &&
          status === 200 && isCss && rewriteEnabled && !headers['set-cookie']?.length;
        if (allowStaticCacheResponse) {
          headers['cache-control'] = staticCacheControlFor(pathname, headers.vary);
          headers.vary = mergeResponseVary(headers);
        } else if (readOnly && status >= 200 && status < 400) {
          headers['cache-control'] = 'no-store';
          delete headers.etag;
          delete headers['last-modified'];
        }
        resetMockHitsOnHtmlNavigation(request, status, isHtml, readOnly, boardContext);
        const safeAreaKey = formatSafeAreaKey(safeArea, rewriteEnabled), cssCache = resolveSafeAreaCssCache(boardContext, runtime);
        const cachedCss = allowRewrittenCssCache && upstreamEtag ? cssCache.get(buildSafeAreaCssCacheKey(service, upstreamPath, upstreamEtag, safeAreaKey)) : null;
        if (cachedCss) {
          result.resume();
          await sendSafeAreaCssResponse({ request, response, status, headers, rewrittenEntry: cachedCss, safeAreaKey, allowCache: true, cssCache, rewriteSafeAreaCss });
          return;
        }
        const encoding = (headers['content-encoding'] ?? '').trim().toLowerCase();
        const supportedEncoding = !encoding || ['identity', 'gzip', 'x-gzip', 'br', 'deflate'].includes(encoding);
        const declaredLength = Number(headers['content-length']);
        const shouldBuffer = request.method !== 'HEAD' && status !== 206 && ![204, 205, 304].includes(status) &&
          supportedEncoding && (isPatchRule || isHtml || (isCss && rewriteEnabled));

        if (!shouldBuffer) {
          return await streamProxyStaticResponse({
            request, response, result, status, headers, allowStaticCacheResponse, bypassStaticCache, tapTrafficResponse,
            tapContext: { traffic: boardContext.traffic, boardId: boardContext.trafficBoardId || boardContext.boardId || null, serviceId: service.id, method: request.method, url: upstreamPath, status, decompress: decompressBody },
          });
        }

        if (Number.isFinite(declaredLength) && declaredLength > maxRewriteBytes) {
          boardContext.onOversized?.(service.id);
          response.writeHead(status, headers);
          response.flushHeaders();
          await streamPromises.pipeline(result, response);
          return;
        }

        const chunks = [];
        let total = 0;
        let oversized = false;
        const iterator = result[Symbol.asyncIterator]();
        while (true) {
          const next = await iterator.next();
          if (next.done) break;
          const chunk = next.value;
          total += chunk.length;
          if (total > maxRewriteBytes) {
            oversized = true;
            boardContext.onOversized?.(service.id);
            response.writeHead(status, headers);
            response.flushHeaders();
            const replay = Readable.from((async function* () {
              yield* chunks;
              yield chunk;
              while (true) {
                const rest = await iterator.next();
                if (rest.done) break;
                yield rest.value;
              }
            })());
            await streamPromises.pipeline(replay, response);
            return;
          }
          chunks.push(chunk);
        }
        if (oversized) return;

        const rawBuffer = Buffer.concat(chunks);
        if (isPatchRule) {
          const patched = await applyPostUpstreamMock({ rule: matchedRule, mockTag, status, headers, rawBuffer, encoding, decompress: decompressBody, response });
          if (patched && !patched.aborted) response.writeHead(patched.status, patched.headers).end(patched.payload);
          return;
        }

        let decoded;
        try {
          decoded = decompressBody(rawBuffer, encoding);
        } catch (error) {
          if (/** @type {any} */ (error)?.code === 'ERR_BUFFER_TOO_LARGE') boardContext.onOversized?.(service.id);
          decoded = null;
        }
        if (!decoded) {
          response.writeHead(status, headers).end(rawBuffer);
          return;
        }

        const text = decoded.toString('utf8');
        if (!isHtml) {
          const contentToken = upstreamEtag || ('body:' + createHash('sha256').update(rawBuffer).digest('hex').slice(0, 16));
          const cacheKey = buildSafeAreaCssCacheKey(service, upstreamPath, contentToken, safeAreaKey);
          await sendSafeAreaCssResponse({ request, response, status, headers, rawText: text, cacheKey, safeAreaKey, allowCache: allowRewrittenCssCache, cssCache, rewriteSafeAreaCss });
          return;
        }
        const isWxaInternalHtml = boardContext.surfaceKind === 'miniapp' && pathname.startsWith('/__wxa__/');
        const isWxaLogicFrame = isWxaInternalHtml && (pathname === '/__wxa__/appservice.html' || pathname.startsWith('/__wxa__/worker'));
        if (isWxaLogicFrame) {
          headers['content-type'] = 'text/html; charset=utf-8';
          delete headers['content-encoding'];
          headers['content-length'] = Buffer.byteLength(text);
          for (const header of ['etag', 'last-modified', 'content-md5', 'digest', 'accept-ranges']) delete headers[header];
          response.writeHead(status, headers).end(text);
          return;
        }
        const isWxaWebviewFrame = isWxaInternalHtml && pathname.startsWith('/__wxa__/webview/');
        const effectiveRewrite = isWxaWebviewFrame ? false : rewriteEnabled;
        const effectiveSafeArea = isWxaWebviewFrame ? { top: 0, right: 0, bottom: 0, left: 0 } : safeArea;
        const effectiveCapsule = isWxaWebviewFrame ? null : (boardContext.capsuleSafeArea ?? null);
        const rewritten = effectiveRewrite ? rewriteSafeAreaHtml(text) : text;
        const themeParam = service.themeVia === 'query' && service.themeParam ? service.themeParam : '';
        const opaque = policies(headers['content-security-policy']).some(items => items.some(item =>
          directive(item) === 'sandbox' && !item.toLowerCase().split(/\s+/).includes('allow-same-origin')));
        const frame = !isWxaWebviewFrame && boardContext.canBind && !opaque && request.headers['sec-fetch-dest'] === 'iframe' &&
          !(status >= 300 && status < 400 && headers.location) &&
          boardContext.frames.issue(service.proxyOrigin, { pageViewportFit: detectViewportFitFromHtml(rewritten) });
        if (frame) headers['cache-control'] = 'no-store';
        const effectiveContainer = containerPayload(service, boardContext.context, isPc, boardContext.device);
        const body = injectBridge(rewritten, headers['content-security-policy'], runtime.canvasOrigin, status >= 400, {
          safeArea: effectiveSafeArea, safeAreaMode: boardContext.context?.safeAreaMode, safeAreaAdapt: boardContext.context?.safeAreaAdapt,
          serviceSafeAreaMode: service.safeAreaMode, container: effectiveContainer, isPc, rewriteEnabled: effectiveRewrite, themeParam, frame,
          reportOnly: headers['content-security-policy-report-only'], phishingMode: boardContext.phishingMode ?? null,
          surfaceKind: boardContext.surfaceKind ?? null, capsuleSafeArea: effectiveCapsule, storageIsolateKeys: appContainerStorageIsolationKeys(service),
        });
        headers['content-type'] = 'text/html; charset=utf-8';
        boardContext.applyStorageIsolation?.(headers);
        delete headers['content-encoding'];
        if (typeof body !== 'string') delete headers['content-length'];
        else headers['content-length'] = Buffer.byteLength(body);
        for (const header of ['etag', 'last-modified', 'content-md5', 'digest', 'accept-ranges']) delete headers[header];
        response.writeHead(status, headers);
        if (typeof body !== 'string') await finishFrame(response, service, boardContext, frame.nonce, body);
        else response.end(body);
      } catch {
        fail();
      }
    });
    request.pipe(upstream);
    request.resume();
  };

  if (boardContext.mockProfile) {
    request.pause();
    void handlePreUpstreamMock(request, response, upstreamPath, boardContext.mockProfile, { hitTracker: boardContext.mockHitTracker ?? null, boardId: boardContext.trafficBoardId || boardContext.boardId || null })
      .then(({ handled, rule, mockTag }) => { if (!handled) forwardToUpstream(rule, mockTag); })
      .catch(fail);
    return;
  }
  forwardToUpstream();
}

/**
 * @param {any} request
 * @param {any} client
 * @param {Buffer} head
 * @param {any} service
 * @param {any} policy
 * @param {any} [identitySession]
 * @param {any} [wsHooks]
 */
export function proxyUpgrade(request, client, head, service, policy, identitySession = null, wsHooks = null) {
  const target = targetFor(service);
  const pathname = requestPath(request.url);
  if (!target || target.static || !pathname || pathname === bridgePath || pathname === bindPath || pathname === AUTH_STATE_PATH || request.method !== 'GET' ||
      request.headers.upgrade?.toLowerCase() !== 'websocket' || !client || client.destroyed || client.readableEnded || !client.writable) return client?.destroy();
  const upstream = upstreamRequest(request, target, service, request.url, true, false, identitySession);
  /** @type {any} */
  let peer;
  /** @type {NodeJS.Timeout | undefined} */
  let handshakeTimer;
  const close = () => { clearTimeout(handshakeTimer); upstream.destroy(); peer?.destroy(); client.destroy(); };
  handshakeTimer = setTimeout(close, 15_000).unref();
  for (const ev of ['error', 'end', 'close']) client.on(ev, close);
  upstream.on('error', close);
  upstream.on('response', response => {
    clearTimeout(handshakeTimer); response.destroy();
    if (client.destroyed) return close();
    rejectUpgradeSocket(client, response.statusCode ?? 502, 'Upgrade Rejected');
  });
  upstream.on('upgrade', (response, socket, buffered) => {
    clearTimeout(handshakeTimer);
    if (client.destroyed || client.readableEnded || !client.writable) { socket.destroy(); return client.destroy(); }
    peer = socket; for (const ev of ['error', 'end', 'close']) socket.on(ev, close);
    if (response.headers['set-cookie']?.length) wsHooks?.recordSetCookies?.(response.headers['set-cookie']);
    const headers = responseHeaders(response, target, request.url, service, policy, wsHooks?.filterSetCookies ?? null);
    const lines = Object.entries({ ...headers, connection: 'Upgrade', upgrade: 'websocket' })
      .flatMap(([name, value]) => [value].flat().map(item => name + ': ' + item));
    client.write(['HTTP/1.1 101 Switching Protocols', ...lines, '', ''].join('\r\n'));
    if (buffered.length) client.write(buffered);
    if (head.length) socket.write(head);
    client.pipe(socket).pipe(client);
  });
  upstream.end();
}
