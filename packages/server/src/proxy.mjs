import { createHash } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { lookup } from 'node:dns';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { readFileSync } from 'node:fs';
import { isStackActive } from '../../canvas/src/board/app-stack.mjs';
import { deviceGeometry } from '@miyoo/schema/layout';
import { decompressResponseBody, lookupLoopback } from './loopback-http.mjs';
import { startFrameLoader } from './frame-loader.mjs';
import { validPreviewId } from './previews.mjs';
import { isValidSlug } from './project-location.mjs';
import { summarizeIdentities } from './identities.mjs';
import { flatServiceSubdomainLabel } from '@miyoo/schema/board-subdomain';
import { containerMatchesContext } from '@miyoo/schema/container';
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
import { allowsUpstreamWrite, lookupPublicOnly, parseControlledRemoteTarget } from './cloud-config.mjs';
import { filterUpstreamSetCookies, rejectUpgradeSocket, stripInternalCookiesFromHeaders } from './public-auth.mjs';
import {
  buildSafeAreaCssCacheKey, createSafeAreaCssCache, formatSafeAreaKey, isHashedImmutableStaticPath, isHmrPath,
  isStaticCacheablePath, mergeResponseVary, mergeVaryHeader, normalizeUpstreamIfNoneMatch, resolveSafeAreaCssCache,
  sendSafeAreaCssResponse, serveStaticUpstream, staticCacheControlFor, streamProxyStaticResponse,
} from './static-upstream.mjs';
import { AUTH_STATE_PATH, buildServiceLoginSummary, handleAuthStateRequest, notifyProxyAuthChanged } from './proxy-auth-state.mjs';

export { createSafeAreaCssCache, isHashedImmutableStaticPath, isStaticCacheablePath, mergeVaryHeader, rewriteSafeAreaCss, rewriteSafeAreaHtml };

const maxRewriteBytes = 5 * 1024 * 1024;

function loadBridgeScript() {
  for (const rel of ['./bridge.js', '../dist/bridge.js', '../bridge.js']) {
    try {
      return readFileSync(new URL(rel, import.meta.url), 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  throw new Error('找不到 bridge.js');
}

const bridgePath = '/__miyoo/bridge.js';
const bridgeScript = loadBridgeScript();
const bindPath = '/__miyoo/frame.js';
const bindScript = '(' + startFrameLoader.toString() + ')();';
// 仅允许同源外部脚本的页面在 HTML 发出后才知道是否为直属画板。
// 未绑定时阻塞脚本只登记就绪回调，设计桥延后请求，不占用业务首脚本的关键路径。
const deferredTools = `(() => {
  const entry = document.currentScript;
  document.addEventListener('DOMContentLoaded', () => {
    import('${bridgePath}?tools').then(module => module.default(entry)).catch(() => {});
  }, { once: true });
})();`;
const safeMethods = ['GET', 'HEAD', 'OPTIONS'];
const loopbackHosts = new Set(['127.0.0.1', 'localhost', '[::1]']);
const hopHeaders = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'];

function loopbackOrigin(value) {
  const url = URL.parse(value);
  return url && ['http:', 'https:'].includes(url.protocol) && url.origin === value && loopbackHosts.has(url.hostname)
    ? url : null;
}

export function serviceDiagnostics(services) {
  const seen = new Map();
  const diagnostics = [];
  for (const [index, service] of services.entries()) {
    const base = '/profile.json/services/' + index;
    const sources = [[service.origin, base + '/origin'],
      ...(service.aliases ?? []).map((alias, i) => [alias, base + '/aliases/' + i])];
    for (const [source, path] of sources) {
      if (seen.has(source) && seen.get(source) !== index) {
        diagnostics.push({ level: 'error', path, code: 'SERVICE_ORIGIN_OVERLAP', message: '多个服务登记了相同的来源' });
      }
      seen.set(source, index);
    }
  }
  return diagnostics;
}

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
  for (const service of profile?.services ?? []) {
    if (!resolvedSlug) continue;
    const prefix = flatSubdomains ? flatServiceSubdomainLabel(service.id, resolvedSlug) : `${service.id}.${resolvedSlug}`;
    if (!prefix) continue;
    const proxyHost = `${prefix}.${host}`;
    const shareCookies = !flatSubdomains && service.shareCookies !== false;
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
        id: service.id, proxy: service.proxy !== false, proxyOrigin: service.proxyOrigin,
        ...(service.proxy === false && { origin: service.origin }),
        ...(typeof service.label === 'string' && { label: service.label }),
        ...buildServiceLoginSummary(service),
        originAgentCluster: service.originAgentCluster !== false,
        safeAreaRewrite: service.safeAreaRewrite !== false,
        shareCookies: service.shareCookies,
        container: service.container && typeof service.container === 'object'
          ? {
            kind: service.container.kind === 'app' ? 'app' : 'browser',
            label: typeof service.container.label === 'string' ? service.container.label : undefined,
            ...(service.container.match === 'explicit-app' ? { match: 'explicit-app' } : {}),
            fullscreenParam: typeof service.container.fullscreen?.param === 'string' ? service.container.fullscreen.param : undefined,
            clientType: typeof service.container.defaults?.clientType === 'string' ? service.container.defaults.clientType : undefined,
            version: typeof service.container.defaults?.version === 'string' ? service.container.defaults.version : undefined,
          }
          : null,
        themeVia: ['query', 'bridge', 'color-scheme'].includes(service.themeVia) ? service.themeVia : null,
        themeParam: service.themeParam,
        configHash: createHash('sha256').update(JSON.stringify({
          id: service.id,
          origin: service.origin,
          proxy: service.proxy !== false,
          label: service.label ?? null,
          aliases: service.aliases ?? null,
          originAgentCluster: service.originAgentCluster !== false,
          safeAreaRewrite: service.safeAreaRewrite !== false,
          shareCookies: service.shareCookies,
          container: service.container ?? null,
          themeVia: service.themeVia ?? null,
          themeParam: service.themeParam ?? null,
        })).digest('hex').slice(0, 16),
      })),
      previews: activePreviews,
      identities: identitySummaries,
      mocks: mockSummaries,
      policy: { liveBudget: policy?.liveBudget ?? {} },
    },
  };
}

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
      const preview = (previews ?? []).find(item =>
        item.previewId === previewId &&
        item.serviceId === baseService.id &&
        item.proxyOrigin === expectedProxyOrigin &&
        item.expiresAt > now);
      if (!preview) return { kind: 'preview-offline', previewId, baseService };
      return {
        kind: 'preview',
        preview,
        service: {
          ...baseService,
          origin: preview.origin,
          aliases: [],
          proxyOrigin: preview.proxyOrigin,
        },
      };
    }
  }
  return { kind: 'invalid' };
}

export function resolveProxyTarget(routing, reqHost, previews = routing?.previews ?? []) {
  const boardTarget = resolveBoardSubdomainTarget(routing, reqHost, previews, resolveBaseProxyTarget);
  if (boardTarget) return boardTarget;
  return resolveBaseProxyTarget(routing, reqHost, previews);
}

export function frameSources(data, runtime, previews = runtime.previews ?? runtime.summary?.previews ?? []) {
  const origins = new Set();
  const direct = new Map(runtime.summary.services.filter(service => !service.proxy).map(service => [service.id, service.origin]));
  for (const service of runtime.services.values()) if (service.proxyOrigin) origins.add(service.proxyOrigin);
  for (const preview of previews ?? []) if (preview?.proxyOrigin) origins.add(preview.proxyOrigin);
  for (const boardOrigin of collectBoardProxyOrigins(data.view?.scenes, runtime.services, previews)) {
    origins.add(boardOrigin);
  }
  for (const board of data.view?.scenes ?? []) {
    if (board.source.kind !== 'url') continue;
    const origin = board.source.url ? new URL(board.source.url).origin : direct.get(board.source.service);
    if (origin) origins.add(origin);
  }
  // CSP 精确端口 80/443 即使被 URL 规范化也要显式列出。
  return [...origins].map(origin => {
    const url = new URL(origin);
    return url.protocol + '//' + url.hostname + ':' + (url.port || (url.protocol === 'https:' ? '443' : '80'));
  }).join(' ') || "'none'";
}

function cleanHeaders(headers) {
  const result = { ...headers };
  const connection = String(headers.connection ?? '').split(',').map(value => value.trim().toLowerCase());
  for (const name of [...hopHeaders, ...connection]) delete result[name];
  return result;
}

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
    if (referer?.origin === source) {
      headers.referer = target.origin + referer.pathname + stripQueryParamRaw(referer.search, '__miyoo_board') + referer.hash;
    }
  }
  stripInternalCookiesFromHeaders(headers);
  if (upgrade) { headers.connection = 'Upgrade'; headers.upgrade = 'websocket'; }
  return applyIdentityToUpstreamHeaders(headers, identitySession, service, cookieHooks);
}

function allowsWrite(request, service) {
  if (request.headers.origin !== service.proxyOrigin) return false;
  const fetchSite = request.headers['sec-fetch-site'];
  return fetchSite === undefined || fetchSite === 'same-origin';
}

function policies(header) {
  return (Array.isArray(header) ? header : [header ?? '']).flatMap(value => value.split(','))
    .map(value => value.split(';').map(item => item.trim()).filter(Boolean)).filter(value => value.length);
}

const directive = value => value.split(/\s+/, 1)[0].toLowerCase();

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

const escapeAttribute = value => value.replace(/[&"'<>]/g, char =>
  ({ '&': '&amp;', '"': '&quot;', "'": '&#39;', '<': '&lt;', '>': '&gt;' })[char]);

function cspNonce(csp, directiveNames) {
  const matched = policies(csp).map(items =>
    directiveNames.map(name => items.find(item => directive(item) === name)).find(Boolean))
    .filter(Boolean);
  const nonces = matched.flatMap(item => [...item.matchAll(/(?:^|\s)'nonce-([a-zA-Z0-9+/_-]+=*)'(?=\s|$)/g)]
    .map(match => match[1]));
  const nonce = nonces.find(value => matched.every(item => {
    const sources = item.split(/\s+/);
    return !sources.some(source => source.startsWith("'nonce-")) || sources.includes("'nonce-" + value + "'");
  })) ?? nonces[0];
  const inlineAllowed = matched.every(item => {
    const sources = item.split(/\s+/);
    if (nonce && sources.includes("'nonce-" + nonce + "'")) return true;
    return sources.includes("'unsafe-inline'") && !sources.some(source =>
      source.startsWith("'nonce-") || source.startsWith("'sha") || source === "'strict-dynamic'");
  });
  return { nonce, inlineAllowed };
}

function viewportWithCover(html) {
  let updated = false;
  const result = html.replace(/<meta\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, tag => {
    if (!/\bname\s*=\s*(?:"viewport"|'viewport'|viewport\b)/i.test(tag)) return tag;
    updated = true;
    if (/\bcontent\s*=\s*("([^"]*)"|'([^']*)')/i.test(tag)) {
      return tag.replace(/\bcontent\s*=\s*("([^"]*)"|'([^']*)')/i, (_, _q, dq, sq) => {
        const quote = dq !== undefined ? '"' : "'";
        const content = dq !== undefined ? dq : sq;
        const next = /\bviewport-fit\s*=/i.test(content)
          ? content.replace(/\bviewport-fit\s*=\s*[^\s,;]+/gi, 'viewport-fit=cover')
          : (content.trim() ? content.trim() + ', viewport-fit=cover' : 'viewport-fit=cover');
        return 'content=' + quote + next + quote;
      });
    }
    return tag.replace(/\/?>$/, ' content="width=device-width, initial-scale=1, viewport-fit=cover"$&');
  });
  return { html: result, updated };
}

// 容器适配器：把画板模拟成真实 App 容器。服务配置声明做法，画板 context 里的 clientType / version 提供取值。
function containerPayload(service, context, isPc) {
  const config = service?.container;
  if (isPc || !containerMatchesContext(config, context)) return null;
  const vars = { ...(config.defaults && typeof config.defaults === 'object' ? config.defaults : {}) };
  for (const key of ['clientType', 'version']) {
    if (typeof context?.[key] === 'string' && context[key]) vars[key] = context[key];
  }
  return {
    kind: config.kind === 'app' ? 'app' : 'browser',
    ...(typeof config.userAgentAppend === 'string' && config.userAgentAppend && { userAgentAppend: config.userAgentAppend }),
    ...(config.fullscreen && typeof config.fullscreen === 'object' && { fullscreen: config.fullscreen }),
    ...(config.presentation && typeof config.presentation === 'object' && { presentation: config.presentation }),
    ...(config.query && { query: config.query }),
    ...(config.storage && { storage: config.storage }),
    ...(config.bridge && { bridge: config.bridge }),
    vars,
  };
}

function injectBridge(html, csp, canvasOrigin, loadFailed, options = {}) {
  const { safeArea, isPc = false, rewriteEnabled = true, themeParam = '', frame = null, phishingMode = null, loadError = null } = options;
  const scriptPolicies = [csp, options.reportOnly].filter(Boolean).flat();
  const { nonce, inlineAllowed } = cspNonce(scriptPolicies, ['script-src-elem', 'script-src', 'default-src']);
  const fromHtml = /<script\b(?:[^>"']|"[^"]*"|'[^']*')*?\snonce\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i.exec(html);
  const scriptNonce = nonce ?? (fromHtml?.[1] || fromHtml?.[2] || fromHtml?.[3]);
  const { nonce: styleNonce, inlineAllowed: styleInlineAllowed } = cspNonce(csp, ['style-src-elem', 'style-src', 'default-src']);
  const themeParamAttr = themeParam ? ' data-miyoo-theme-param="' + escapeAttribute(themeParam) + '"' : '';
  const loadErrorAttr = loadError ? ' data-miyoo-load-error="' + escapeAttribute(JSON.stringify(loadError)) + '"' : '';
  const styleNonceAttr = styleNonce ? ' data-miyoo-style-nonce="' + escapeAttribute(styleNonce) + '"' : '';
  const trusted = policies(scriptPolicies).some(items => items.some(item => directive(item) === 'require-trusted-types-for'));
  const common = ' data-miyoo-canvas-origin="' + escapeAttribute(canvasOrigin) + '"' +
    (trusted ? ' data-miyoo-trusted-types="true"' : '');
  const nonceAttr = scriptNonce ? ' nonce="' + escapeAttribute(scriptNonce) + '"' : '';
  const prelude = frame ? '<script' + (inlineAllowed ? '' : ' src="' + bindPath + '"') +
    common + ' data-miyoo-frame="' + frame.nonce + '" data-miyoo-release="' + frame.release + '"' +
    (loadFailed ? ' data-miyoo-load-failed="true"' : '') + nonceAttr + '>' + (inlineAllowed ? bindScript : '') + '</script>' : '';
  function bridgeTag(bound) {
    const pc = bound?.isPc ?? isPc;
    const area = bound?.safeArea ?? (frame ? null : safeArea);
    const rewrite = bound?.rewriteEnabled ?? rewriteEnabled;
    const src = frame && !inlineAllowed ? bridgePath + '?frame=' + frame.nonce : bridgePath;
    const toolsOnly = frame && inlineAllowed && !bound;
    return '<script src="' + src + '"' + common +
      (toolsOnly ? ' async fetchpriority="low"' : '') +
      (!pc && area ? ' data-miyoo-safe-area="' + escapeAttribute(JSON.stringify(area)) + '"' : '') +
      (pc ? ' data-miyoo-pc="true"' : '') +
      (rewrite ? '' : ' data-miyoo-safe-area-rewrite="false"') +
      (bound ? ' data-miyoo-board="' + escapeAttribute(bound.boardId) + '"' : '') +
      (bound?.container ? ' data-miyoo-container="' + escapeAttribute(JSON.stringify(bound.container)) + '"' : '') +
      (bound?.stack ? ' data-miyoo-stack="true"' : '') +
      themeParamAttr + styleNonceAttr + (['scenario-only', 'visitor-login', 'none'].includes(phishingMode) ? ' data-miyoo-phishing-mode="' + phishingMode + '"' : '') +
      (loadFailed ? ' data-miyoo-load-failed="true"' + loadErrorAttr : '') + nonceAttr + '></script>';
  }

  // 省略 head 时也要让浏览器先解析原来的 doctype 和 html，避免进入怪异模式。
  let index = 0;
  const tags = /<!--[\s\S]*?-->|<!doctype\b[^>]*>|<\/?[a-z][\w:-]*(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
  for (const tag of html.matchAll(tags)) {
    if (html.slice(index, tag.index).trim() || !/^<(?:!--|!doctype\b|(?:html|head)(?=[\s/>]))/i.test(tag[0])) break;
    index = tag.index + tag[0].length;
    if (/^<head(?=[\s/>])/i.test(tag[0])) break;
  }
  const prefix = html.slice(0, index) + prelude;
  let rest = html.slice(index);
  if (!isPc) {
    const vp = viewportWithCover(rest);
    rest = vp.html;
    const headExtras = [];
    if (!vp.updated) headExtras.push('<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">');
    if (!frame && safeArea && styleInlineAllowed) {
      const vars = `:root{--miyoo-safe-top:${safeArea.top}px;--miyoo-safe-right:${safeArea.right}px;--miyoo-safe-bottom:${safeArea.bottom}px;--miyoo-safe-left:${safeArea.left}px;}`;
      headExtras.push('<style id="miyoo-safe-style"' + (styleNonce ? ' nonce="' + escapeAttribute(styleNonce) + '"' : '') + '>' + vars + '</style>');
    }
    if (headExtras.length) {
      const closeHead = /<\/head\s*>/i.exec(rest);
      if (closeHead) {
        rest = rest.slice(0, closeHead.index) + headExtras.join('') + rest.slice(closeHead.index);
      }
    }
  }
  // 只允许外部脚本时先交付整个文档，由桥脚本请求等待确认，避免 HTML 占满同源连接。
  if (!frame || !inlineAllowed) return prefix + bridgeTag() + rest;
  return { prefix, finish: bound => bridgeTag(bound) + rest };
}

function upstreamRequest(request, target, service, path = request.url, upgrade = false, options = {}, identitySession = null, cookieHooks = null) {
  const transport = target.protocol === 'https:' ? https : http;
  const lookupFn = service.upstreamType === 'remote' ? (service.allowPrivateTarget ? lookup : lookupPublicOnly) : lookupLoopback;
  return transport.request(target, {
    path, method: request.method, lookup: lookupFn,
    headers: upstreamHeaders(request, service, target, upgrade, options, identitySession, cookieHooks),
  });
}

function targetFor(service) {
  if (!service?.proxyOrigin) return null;
  if (service.upstreamType === 'static') return { static: true };
  if (service.upstreamType === 'remote') return parseControlledRemoteTarget(service.origin, { allowPrivateTarget: Boolean(service.allowPrivateTarget) });
  return loopbackOrigin(service.origin);
}

function requestPath(url) {
  return url?.startsWith('/') && !url.startsWith('//') && !/[\\#]/.test(url) ? url.split('?')[0] : null;
}

export function resolveProxyBoardContext(data, service, preview, requestUrl, refererHeader, boardId) {
  if (!service) return { isPc: false, safeArea: { top: 0, right: 0, bottom: 0, left: 0 } };
  const scenes = (data?.view ?? data?.canvas)?.scenes ?? [];
  const defaults = (data?.view ?? data?.canvas)?.defaults;
  const candidates = scenes.filter(scene => {
    if (scene.source?.kind !== 'url' || scene.source.service !== service.id) return false;
    const previewId = typeof scene['x-preview'] === 'string' && scene['x-preview'] ? scene['x-preview'] : null;
    return preview ? previewId === preview.previewId : !previewId;
  });
  if (!candidates.length) {
    return { isPc: false, safeArea: { top: 0, right: 0, bottom: 0, left: 0 } };
  }
  const normalizedUrl = value => {
    const parsed = URL.parse(value, 'http://localhost');
    if (!parsed) return null;
    parsed.searchParams.delete('__miyoo_board');
    if (service.themeVia === 'query' && service.themeParam) parsed.searchParams.delete(service.themeParam);
    return parsed.pathname + parsed.search;
  };
  const refUrl = refererHeader ? URL.parse(refererHeader) : null;
  const refPath = refUrl ? refUrl.pathname + refUrl.search : null;
  // 仅宿主确认的 ID 能选容器，且必须同时属于该服务、该预览并启用桥。路径只供资源样式改写。
  const enabled = candidates.filter(scene => scene.embed?.bridge !== false);
  const canBind = enabled.length > 0;
  const exactBoard = boardId ? enabled.filter(scene => scene.id === boardId) : [];
  const reqTarget = normalizedUrl(requestUrl);
  const refTarget = refPath ? normalizedUrl(refPath) : null;
  const pathMatch = target => (target ? candidates.filter(scene => normalizedUrl(scene.source.path) === target) : []);
  const reqMatches = pathMatch(reqTarget);
  const refMatches = pathMatch(refTarget);
  let matchedList = null;
  if (exactBoard.length) matchedList = exactBoard;
  else if (reqMatches.length === 1) matchedList = reqMatches;
  else if (refMatches.length === 1) matchedList = refMatches;
  else if (candidates.length === 1) matchedList = candidates;
  if (!matchedList) {
    return {
      boardId: '', canBind,
      ambiguous: true,
      isPc: false,
      stack: false,
      context: null,
      safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
    };
  }
  const nonPc = matchedList.find(scene => !deviceGeometry(scene, data?.layout?.nodes?.[scene.id], defaults, data?.devices).isPc);
  const chosen = nonPc ?? matchedList[0];
  const geom = deviceGeometry(chosen, data?.layout?.nodes?.[chosen.id], defaults, data?.devices);
  const context = exactBoard.length && chosen.context && typeof chosen.context === 'object' ? chosen.context : null;
  return {
    boardId: exactBoard.length ? chosen.id : '', canBind,
    isPc: geom.isPc,
    context,
    // 与画布 isStackActive 同源：页面桥据此在首帧决定是否接管历史状态，不必等宿主异步消息。
    stack: exactBoard.length > 0 && isStackActive(
      { context: context ?? {}, device: { isPc: geom.isPc, kind: geom.kind } },
      { url: true, offline: false, container: service.container },
    ),
    safeArea: geom.isPc ? { top: 0, right: 0, bottom: 0, left: 0 } : {
      top: Math.round(geom.top * 100) / 100,
      right: Math.round(geom.right * 100) / 100,
      bottom: Math.round(geom.bottom * 100) / 100,
      left: Math.round(geom.left * 100) / 100,
    },
  };
}

function decompressBody(buffer, encoding) {
  return decompressResponseBody(buffer, encoding, { maxOutputLength: maxRewriteBytes, onUnknown: 'null' });
}

async function serveScript(request, response, pathname, service, boardContext) {
  if (!['GET', 'HEAD'].includes(request.method)) return response.writeHead(405, { Allow: 'GET, HEAD' }).end();
  const headers = {
    'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
  };
  if (request.method === 'HEAD') return response.writeHead(200, headers).end();
  const query = new URL(request.url, service.proxyOrigin).searchParams;
  const localScript = request.headers['sec-fetch-site'] === 'same-origin' && request.headers['sec-fetch-dest'] === 'script';
  if (pathname === bindPath) return response.writeHead(200, headers).end(bindScript);
  if (query.has('tools')) {
    headers['cross-origin-resource-policy'] = 'same-origin';
    return response.writeHead(200, headers).end('export default function connect(miyooDeferredEntry) {\n' + bridgeScript + '\n}');
  }
  let setup = '';
  const nonce = query.get('frame');
  if (nonce && localScript) {
    headers['cross-origin-resource-policy'] = 'same-origin';
    const id = await boardContext.frames.take(nonce, service.proxyOrigin, response);
    if (response.destroyed) return;
    const bound = confirmedFrame(service, boardContext, id);
    if (!bound) return response.writeHead(200, headers).end(deferredTools);
    const payload = {
      miyooBoard: bound.boardId,
      miyooSafeArea: JSON.stringify(bound.safeArea),
      miyooPc: String(bound.isPc),
      miyooSafeAreaRewrite: String(bound.rewriteEnabled),
      miyooContainer: JSON.stringify(bound.container),
      miyooStack: String(bound.stack === true),
    };
    setup = 'Object.assign(document.currentScript.dataset,' + JSON.stringify(payload) + ');\n';
  }
  response.writeHead(200, headers).end(setup + bridgeScript);
}

function confirmedFrame(service, boardContext, id) {
  const frame = id && boardContext.resolveFrame(id);
  return id && frame?.boardId === id ? {
    ...frame,
    rewriteEnabled: service.safeAreaRewrite !== false && !frame.isPc,
    container: containerPayload(service, frame.context, frame.isPc),
    stack: !frame.isPc && frame.stack === true,
  } : null;
}

// 同一个 HTTP 响应分两段。先发引导，确认后再发静态桥和业务原文。
// 浏览器按正常顺序解析标签，不调用 Trusted Types 保护的 HTML 或脚本 URL 写入接口。
async function finishFrame(response, service, boardContext, nonce, body) {
  const pending = boardContext.frames.take(nonce, service.proxyOrigin, response);
  response.write(body.prefix);
  const id = await pending;
  if (response.destroyed) return;
  response.end(body.finish(confirmedFrame(service, boardContext, id)));
}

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
  const fail = err => sendProxyFailure({ err, request, response, service, target, upstreamPath, runtime, boardContext, safeArea, isPc, rewriteEnabled, injectBridge });
  const isGetOrHead = request.method === 'GET' || request.method === 'HEAD';
  const fetchDest = request.headers['sec-fetch-dest'] ?? '';
  const isDocumentOrStyleDest = fetchDest === 'document' || fetchDest === 'iframe' || (rewriteEnabled && fetchDest === 'style');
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
        injectBridge, rewriteSafeAreaHtml, rewriteSafeAreaCss, finishFrame, resetMockHitsOnHtmlNavigation, allowStaticCache: !matchedRule,
      }).catch(fail);
      return;
    }
    const isPatchRule = matchedRule?.mode === 'patch';
    const bypassStaticCache = Boolean(boardContext.bypassStaticCache);
    const allowStaticCacheRequest = !bypassStaticCache && isGetOrHead && !matchedRule && !isDocumentOrStyleDest && isStaticCacheablePath(pathname, { rewriteCss: rewriteEnabled });
    const cookieHooks = (boardContext.observeMainRequestCookie || boardContext.mergeInheritedCookies) ? boardContext : null;
    const upstream = upstreamRequest(request, target, service, upstreamPath, false, { disableConditional: !allowStaticCacheRequest, allowCompression: allowStaticCacheRequest }, boardContext.identitySession, cookieHooks);
    upstream.on('error', fail);
    upstream.on('upgrade', (_response, socket) => { socket.destroy(); fail(); });
    response.on('close', () => upstream.destroy());
    request.on('error', () => upstream.destroy());
    upstream.on('response', async result => {
      try {
        const status = result.statusCode;
        const upstreamEtag = typeof result.headers.etag === 'string' ? result.headers.etag.trim() : '';
        const observedCookieChange = result.headers['set-cookie']?.length ? (boardContext.recordSetCookies?.(result.headers['set-cookie']) ?? null) : null;
        const headers = responseHeaders(result, target, upstreamPath, service, runtime.policy, boardContext.filterSetCookies);
        notifyProxyAuthChanged({ request, responseHeaders: headers, service, runtime, boardContext, observedChanged: observedCookieChange });
        if (mockTag && matchedRule?.mode === 'fault') headers['x-miyoo-mock'] = mockTag;
        const contentType = headers['content-type'] ?? '';
        const isHtml = /^text\/html(?:\s*;|$)/i.test(contentType);
        const isCss = /^text\/css(?:\s*;|$)/i.test(contentType);
        const isJson = /^(?:application\/(?:[a-z0-9.+-]+\+)?json|text\/json)(?:\s*;|$)/i.test(contentType);
        const isNonStaticJson = isJson && !/\.map$/i.test(pathname);
        const isEventStream = /^text\/event-stream(?:\s*;|$)/i.test(contentType);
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
          await pipeline(result, response);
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
            await pipeline(replay, response);
            return;
          }
          chunks.push(chunk);
        }
        if (oversized) return;

        const rawBuffer = Buffer.concat(chunks);
        if (isPatchRule) {
          const patched = await applyPostUpstreamMock({
            rule: matchedRule,
            mockTag,
            status,
            headers,
            rawBuffer,
            encoding,
            decompress: decompressBody,
            response,
          });
          if (patched && !patched.aborted) {
            response.writeHead(patched.status, patched.headers);
            response.end(patched.payload);
          }
          return;
        }

        let decoded;
        try {
          decoded = decompressBody(rawBuffer, encoding);
        } catch (error) {
          if (error?.code === 'ERR_BUFFER_TOO_LARGE') boardContext.onOversized?.(service.id);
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
        const rewritten = rewriteEnabled ? rewriteSafeAreaHtml(text) : text;
        const themeParam = service.themeVia === 'query' && service.themeParam ? service.themeParam : '';
        const opaque = policies(headers['content-security-policy']).some(items => items.some(item =>
          directive(item) === 'sandbox' && !item.toLowerCase().split(/\s+/).includes('allow-same-origin')));
        const frame = boardContext.canBind && !opaque && request.headers['sec-fetch-dest'] === 'iframe' &&
          !(status >= 300 && status < 400 && headers.location) &&
          boardContext.frames.issue(service.proxyOrigin);
        if (frame) headers['cache-control'] = 'no-store';
        const body = injectBridge(rewritten, headers['content-security-policy'], runtime.canvasOrigin, status >= 400,
          { safeArea, isPc, rewriteEnabled, themeParam, frame, reportOnly: headers['content-security-policy-report-only'], phishingMode: boardContext.phishingMode ?? null });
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

export function proxyUpgrade(request, client, head, service, policy, identitySession = null, wsHooks = null) {
  const target = targetFor(service);
  const pathname = requestPath(request.url);
  if (!target || target.static || !pathname || pathname === bridgePath || pathname === bindPath || pathname === AUTH_STATE_PATH || request.method !== 'GET' ||
      request.headers.upgrade?.toLowerCase() !== 'websocket' || !client || client.destroyed || client.readableEnded || !client.writable) return client?.destroy();
  const upstream = upstreamRequest(request, target, service, request.url, true, false, identitySession);
  let peer;
  let handshakeTimer;
  const close = () => { clearTimeout(handshakeTimer); upstream.destroy(); peer?.destroy(); client.destroy(); };
  handshakeTimer = setTimeout(close, 15_000).unref();
  for (const ev of ['error', 'end', 'close']) client.on(ev, close);
  upstream.on('error', close);
  upstream.on('response', response => {
    clearTimeout(handshakeTimer); response.destroy();
    if (client.destroyed) return close();
    rejectUpgradeSocket(client, response.statusCode, 'Upgrade Rejected');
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
