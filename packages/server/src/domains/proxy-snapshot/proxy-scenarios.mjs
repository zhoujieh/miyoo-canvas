// @ts-check
import { setTimeout as delay } from 'node:timers/promises';
import {
  boardNeedsIsolatedSubdomain,
  boardSubdomainLabel,
  buildBoardProxyOrigin,
  effectiveBoardIdentityId,
  effectiveBoardMockId,
  flatBoardSubdomainLabel,
  isBoardSubdomainLabel,
  isFlatBoardSubdomainLabel,
} from '@miyoo/schema/board-subdomain';
import { isProxiedServiceSource } from '@miyoo/schema/surface-model';
import { isInternalMiyooCookieName } from '@miyoo/schema/service-login';
import {
  applyDeepPatch,
  matchMockRule,
  MAX_MOCK_DELAY_MS,
  serializeMockBody,
} from '../surfaces/mock-engine.mjs';
import { collectManagedHeaderNames, formatCookieHeader, parseCookieString, applySetCookieToJar } from '../security-public/identities.mjs';
import { isNonAuthNoiseCookieName } from './proxy-auth-state.mjs';
import { appContainerQueryParamNames, filterSetCookiesByExcludedNames, toExcludedCookieNameSet } from './proxy-container-isolation.mjs';
import { filterUpstreamSetCookies, stripInternalMiyooCookies } from '../security-public/public-auth.mjs';
import {
  checkPublicProxyWriteGate,
  filterPublicProxyResponseSetCookies,
  isScenarioOnlyContext,
  resolvePublicPhishingMode,
} from '../security-public/public-proxy-policy.mjs';

/**
 * 为项目构建画板子域索引（b--<boardKey> -> board）及扩展 frame-src 来源集合。
 * @param {any[]} [canvasScenes]
 * @returns {Map<string, any>}
 */
export function buildBoardSubdomainIndex(canvasScenes = []) {
  /** @type {Map<string, any>} */
  const byLabel = new Map();
  for (const scene of Array.isArray(canvasScenes) ? canvasScenes : []) {
    if (!scene?.id) continue;
    const label = boardSubdomainLabel(scene.id);
    if (label && !byLabel.has(label)) {
      byLabel.set(label, scene);
    }
  }
  return byLabel;
}

/**
 * @param {any[]} [scenes]
 * @param {Map<string, any> | undefined} [services]
 * @param {any[]} [previews]
 * @returns {string[]}
 */
export function collectBoardProxyOrigins(scenes = [], services, previews = []) {
  /** @type {string[]} */
  const origins = [];
  /** @type {Map<string, any>} */
  const serviceById = new Map();
  for (const svc of services?.values?.() ?? []) {
    if (svc?.id && svc.proxyOrigin) serviceById.set(svc.id, svc);
  }
  for (const board of scenes ?? []) {
    if (!isProxiedServiceSource(board?.source) || !boardNeedsIsolatedSubdomain(board)) continue;
    const svc = serviceById.get(board.source.service);
    if (!svc?.proxyOrigin) continue;
    let baseOrigin = svc.proxyOrigin;
    const previewId = typeof board['x-preview'] === 'string' && board['x-preview'] ? board['x-preview'] : null;
    if (previewId) {
      const preview = (previews ?? []).find(item => item?.previewId === previewId && item?.serviceId === svc.id);
      if (!preview?.proxyOrigin) continue;
      baseOrigin = preview.proxyOrigin;
    }
    const boardOrigin = buildBoardProxyOrigin(baseOrigin, board.id);
    if (boardOrigin) origins.push(boardOrigin);
  }
  return origins;
}

/**
 * @param {any[]} [canvasScenes]
 * @param {Map<string, any> | undefined} [services]
 * @param {string | undefined} [slug]
 * @returns {Map<string, { board: any, serviceId: string, slug: string }>}
 */
export function buildFlatBoardSubdomainIndex(canvasScenes = [], services, slug) {
  /** @type {Map<string, { board: any, serviceId: string, slug: string }>} */
  const byLabel = new Map();
  if (!slug) return byLabel;
  /** @type {Set<string>} */
  const serviceIds = new Set();
  for (const svc of services?.values?.() ?? []) {
    if (svc?.id && svc.proxy !== false) serviceIds.add(svc.id);
  }
  for (const scene of Array.isArray(canvasScenes) ? canvasScenes : []) {
    if (!scene?.id || !isProxiedServiceSource(scene.source)) continue;
    if (!serviceIds.has(scene.source.service) || !boardNeedsIsolatedSubdomain(scene)) continue;
    const label = flatBoardSubdomainLabel(scene.source.service, slug, scene.id);
    if (label && !byLabel.has(label)) {
      byLabel.set(label, { board: scene, serviceId: scene.source.service, slug });
    }
  }
  return byLabel;
}

/**
 * 解析带 `b--<boardKey>.` 或公网单层 `b--<hash12>.` 前缀的画板级代理目标；非 `b--` 前缀返回 null 交回既有逻辑。
 * @param {any} routing
 * @param {string} reqHost
 * @param {any[]} previews
 * @param {(routing: any, restHost: string, previews: any[]) => any} resolveBase
 * @returns {any}
 */
export function resolveBoardSubdomainTarget(routing, reqHost, previews, resolveBase) {
  if (!routing || typeof reqHost !== 'string') return null;
  const dot = reqHost.indexOf('.');
  if (dot <= 0) return null;
  const label = reqHost.slice(0, dot);
  if (!label.startsWith('b--')) return null;
  const proto = routing.protocol === 'https' ? 'https' : 'http';
  if (routing.flatSubdomains && isFlatBoardSubdomainLabel(label)) {
    const restHost = reqHost.slice(dot + 1);
    if (routing.canvasHost && restHost !== routing.canvasHost) return { kind: 'invalid' };
    const entry = routing.flatBoardsByLabel?.get(label) ?? null;
    if (!entry?.board) return { kind: 'invalid' };
    let baseService = null;
    for (const svc of routing.services?.values?.() ?? []) {
      if (svc.id === entry.serviceId && svc.proxy !== false) {
        baseService = svc;
        break;
      }
    }
    if (!baseService) return { kind: 'invalid' };
    const identityId = effectiveBoardIdentityId(entry.board);
    const mockId = effectiveBoardMockId(entry.board);
    return {
      kind: 'main',
      board: entry.board,
      identityId,
      mockId,
      service: {
        ...baseService,
        proxyOrigin: `${proto}://${reqHost}`,
        // 公网单层画板隔离代理强制 Host-only Cookie，绝不跨子域共享。
        cookieDomain: null,
      },
    };
  }
  if (!isBoardSubdomainLabel(label)) return { kind: 'invalid' };
  const baseHost = reqHost.slice(dot + 1);
  const base = resolveBase(routing, baseHost, previews);
  if (base.kind !== 'main' && base.kind !== 'preview') return base;
  const board = routing.boardsBySubdomain?.get(label) ?? null;
  if (!board || !isProxiedServiceSource(board.source) || board.source.service !== base.service.id) {
    return { kind: 'invalid' };
  }
  const boardPreviewId = typeof board['x-preview'] === 'string' && board['x-preview'] ? board['x-preview'] : null;
  const resolvedPreviewId = base.kind === 'preview' ? base.preview?.previewId ?? null : null;
  if (boardPreviewId !== resolvedPreviewId) {
    return { kind: 'invalid' };
  }
  const identityId = effectiveBoardIdentityId(board);
  const mockId = effectiveBoardMockId(board);
  return {
    ...base,
    board,
    identityId,
    mockId,
    service: {
      ...base.service,
      proxyOrigin: `${proto}://${reqHost}`,
      // 绑定场景身份的画板强制 Host-only Cookie，绝不回写到 <slug>.miyoo.localhost 共享域。
      cookieDomain: identityId ? null : base.service.cookieDomain,
    },
  };
}

/**
 * 本机代理进程内存主预览域 Cookie 镜像（按 serviceId 隔离，挂载在单项目 runtime 上等价按 (project, service) 隔离）。
 * 仅在非公网评审台模式下启用，不落盘、重启清空。
 * @param {{ maxServices?: number, maxCookies?: number, maxBytes?: number }} [options]
 */
export function createMainCookieMirror({ maxServices = 32, maxCookies = 64, maxBytes = 16 * 1024 } = {}) {
  /** @type {Map<string, Map<string, string>>} */
  const jars = new Map();
  /** @param {string} serviceId */
  function getOrCreateJar(serviceId) {
    if (!serviceId) return null;
    let jar = jars.get(serviceId);
    if (!jar) {
      if (jars.size >= maxServices) { const oldestKey = jars.keys().next().value; if (oldestKey !== undefined) jars.delete(oldestKey); }
      jar = new Map(); jars.set(serviceId, jar);
    }
    return jar;
  }
  return {
    /** @param {string} serviceId @param {string} rawCookieHeader @param {Iterable<string> | null} [excludedNames] */
    observeRequestCookie(serviceId, rawCookieHeader, excludedNames = null) {
      if (!serviceId || typeof rawCookieHeader !== 'string') return false;
      const excluded = toExcludedCookieNameSet(excludedNames);
      const cleaned = stripInternalMiyooCookies(rawCookieHeader);
      const parsed = cleaned ? parseCookieString(cleaned) : null;
      const jar = parsed?.size ? getOrCreateJar(serviceId) : null;
      if (!jar || !parsed) return false;
      let changed = false, currentBytes = 0;
      for (const [k, v] of jar) currentBytes += Buffer.byteLength(k, 'utf8') + Buffer.byteLength(v, 'utf8') + 2;
      for (const [name, value] of parsed) {
        if (excluded?.has(name)) continue;
        const hasExisting = jar.has(name), prevVal = hasExisting ? jar.get(name) : null;
        if ((hasExisting && prevVal === value) || (!hasExisting && jar.size >= maxCookies)) continue;
        const prevBytes = hasExisting ? Buffer.byteLength(name, 'utf8') + Buffer.byteLength(prevVal ?? '', 'utf8') + 2 : 0;
        const nextBytes = Buffer.byteLength(name, 'utf8') + Buffer.byteLength(value, 'utf8') + 2;
        if (currentBytes - prevBytes + nextBytes > maxBytes) continue;
        currentBytes = currentBytes - prevBytes + nextBytes; jar.set(name, value); changed = true;
      }
      return changed;
    },
    /** @param {string} serviceId @param {any} rawSetCookies @param {Iterable<string> | null} [excludedNames] */
    observeSetCookies(serviceId, rawSetCookies, excludedNames = null) {
      if (!serviceId || !rawSetCookies) return false;
      const safe = filterSetCookiesByExcludedNames(filterUpstreamSetCookies(Array.isArray(rawSetCookies) ? rawSetCookies : [rawSetCookies]), excludedNames);
      return safe.length ? applySetCookieToJar(/** @type {Map<string, string>} */ (getOrCreateJar(serviceId)), safe, { maxCookies, maxBytes }) : false;
    },
    /** @param {string} serviceId @param {string | undefined | null} boardCookieHeader */
    mergeWithMirror(serviceId, boardCookieHeader) {
      const jar = serviceId ? jars.get(serviceId) : null;
      if (!jar || !jar.size) return typeof boardCookieHeader === 'string' && boardCookieHeader ? boardCookieHeader : null;
      const merged = new Map(jar);
      if (typeof boardCookieHeader === 'string' && boardCookieHeader) {
        const cleaned = stripInternalMiyooCookies(boardCookieHeader);
        if (cleaned) {
          for (const [name, value] of parseCookieString(cleaned)) {
            merged.set(name, value);
          }
        }
      }
      return formatCookieHeader(merged);
    },
    /** @param {string} serviceId */
    hasObservedCookie(serviceId) {
      const jar = serviceId ? jars.get(serviceId) : null;
      if (!jar?.size) return false;
      for (const [name, value] of jar) if (!isInternalMiyooCookieName(name) && !isNonAuthNoiseCookieName(name) && value) return true;
      return false;
    },
    clear() { jars.clear(); },
  };
}

/**
 * 为代理请求组装身份隔离会话、Set-Cookie 回写与 Vault 过滤、公网写策略门控、模拟方案与脱敏流量采集器。
 * @param {{ resolved: any, routing: any, identityStore: any, traffic: any, mainCookieMirror?: any, mockHitTracker?: any, publicSession?: any, isPublicReview?: boolean }} params
 */
export function buildScenarioProxyContext({
  resolved,
  routing,
  identityStore,
  traffic,
  mainCookieMirror = null,
  mockHitTracker = null,
  publicSession = null,
  isPublicReview = false,
}) {
  const boardId = resolved?.board?.id ?? null;
  const effectiveIdentityId = resolved?.identityId || resolved?.service?.defaultIdentity || null;
  const isScenarioOnly = isScenarioOnlyContext({ isPublicReview, service: resolved?.service, effectiveIdentityId });
  const hasVisitorScope = !isPublicReview || Boolean(publicSession?.visitorKey);
  const visitorScope = isPublicReview
    ? (publicSession?.visitorKey ? { visitorKey: publicSession.visitorKey, sessionExp: publicSession.exp ?? null } : null)
    : undefined;

  if (boardId && hasVisitorScope) {
    identityStore?.observeBoardIdentity?.(boardId, effectiveIdentityId, routing?.profileIdentities, visitorScope);
  }
  let identitySession = null;
  if (effectiveIdentityId && hasVisitorScope) {
    identitySession = identityStore?.prepareUpstream(effectiveIdentityId, routing?.profileIdentities, visitorScope) ?? null;
  } else if (isScenarioOnly) {
    identitySession = {
      identityId: null,
      visitorKey: publicSession?.visitorKey ?? null,
      cookieHeader: null,
      headers: [],
      managedHeaderNames: collectManagedHeaderNames(routing?.profileIdentities),
    };
  }
  // 仅非公网评审台、未绑定身份（含 defaultIdentity）且服务允许共享 Cookie 时，启用主预览域 Cookie 镜像与 mock-only 画板继承。
  const canUseMainCookieMirror = !isPublicReview &&
    Boolean(mainCookieMirror) &&
    Boolean(resolved?.service?.id) &&
    !effectiveIdentityId &&
    resolved?.service?.shareCookies !== false;
  const isMainPreviewDomain = canUseMainCookieMirror && !resolved?.board;
  const shouldInheritMainCookies = canUseMainCookieMirror && Boolean(resolved?.board) && Boolean(resolved?.mockId);
  const containerCookieNames = canUseMainCookieMirror ? appContainerQueryParamNames(resolved?.service) : [];

  return {
    effectiveIdentityId,
    isScenarioOnly,
    publicSession: isPublicReview ? (publicSession ?? null) : null,
    phishingMode: resolvePublicPhishingMode({ isPublicReview, service: resolved?.service, isScenarioOnly }),
    identitySession,
    observeMainRequestCookie: isMainPreviewDomain
      ? /** @param {string} rawCookie */ rawCookie => mainCookieMirror.observeRequestCookie(resolved.service.id, rawCookie, containerCookieNames)
      : null,
    mergeInheritedCookies: shouldInheritMainCookies
      ? /** @param {string | undefined | null} boardCookie */ boardCookie => mainCookieMirror.mergeWithMirror(resolved.service.id, boardCookie)
      : null,
    recordSetCookies: effectiveIdentityId && identityStore && hasVisitorScope
      ? /** @param {any} setCookies */ setCookies => {
          const safe = filterUpstreamSetCookies(Array.isArray(setCookies) ? setCookies : [setCookies]);
          if (!safe.length) return false;
          return identityStore.recordSetCookies(effectiveIdentityId, safe, routing?.profileIdentities, visitorScope);
        }
      : (isMainPreviewDomain
          ? /** @param {any} setCookies */ setCookies => mainCookieMirror.observeSetCookies(resolved.service.id, setCookies, containerCookieNames)
          : null),
    filterSetCookies: isPublicReview
      ? /** @param {any} rawSetCookies @param {any} rewriteSetCookie */ (rawSetCookies, rewriteSetCookie) => filterPublicProxyResponseSetCookies(rawSetCookies, {
          service: resolved?.service,
          isScenarioOnly,
          rewriteSetCookie,
        })
      : null,
    checkWriteGate: isPublicReview
      ? /** @param {string} pathname */ pathname => checkPublicProxyWriteGate({
          service: resolved?.service,
          pathname,
          role: publicSession?.role ?? null,
          isScenarioOnly,
        })
      : null,
    applyStorageIsolation: boardId && identityStore?.consumeBoardStorageReset && hasVisitorScope
      ? /** @param {Record<string, any>} headers */ headers => {
          const plan = identityStore.consumeBoardStorageReset(boardId, visitorScope);
          if (!plan) return headers;
          if (isScenarioOnly) {
            const exposed = new Set(Array.isArray(resolved?.service?.exposeCookieNames) ? resolved.service.exposeCookieNames : []);
            return applyBoardStorageIsolationHeaders(headers, {
              ...plan,
              expireCookieNames: (plan.expireCookieNames ?? []).filter(/** @param {string} name */ name => exposed.has(name)),
            });
          }
          return applyBoardStorageIsolationHeaders(headers, plan);
        }
      : null,
    mockProfile: resolved?.mockId ? (routing?.mocks?.get(resolved.mockId) ?? null) : null,
    mockHitTracker: resolved?.mockId && mockHitTracker ? mockHitTracker : null,
    resetMockHits: resolved?.mockId && mockHitTracker ? () => mockHitTracker.resetBoard(boardId) : null,
    traffic,
  };
}

/**
 * 同画板切换身份后的首份 HTML 响应注入子域存储清理头与旧 Host-only Cookie 过期指令，
 * 仅作用于当前 `b--` 画板子域，不触及父域共享 Cookie。
 * @param {Record<string, any>} headers
 * @param {any} resetPlan
 */
export function applyBoardStorageIsolationHeaders(headers, resetPlan) {
  if (!resetPlan || !headers || typeof headers !== 'object') return headers;
  if (resetPlan.clearStorage) {
    headers['clear-site-data'] = '"storage"';
  }
  const expireNames = Array.isArray(resetPlan.expireCookieNames) ? resetPlan.expireCookieNames : [];
  if (expireNames.length) {
    const existing = headers['set-cookie']
      ? (Array.isArray(headers['set-cookie']) ? [...headers['set-cookie']] : [headers['set-cookie']])
      : [];
    const freshlySet = new Set(
      existing
        .map(raw => String(raw).split(';', 1)[0]?.split('=', 1)[0]?.trim())
        .filter(Boolean),
    );
    for (const name of expireNames) {
      if (!name || freshlySet.has(name)) continue;
      existing.push(`${name}=; Path=/; Max-Age=0`);
    }
    if (existing.length) headers['set-cookie'] = existing;
  }
  return headers;
}

/**
 * 向上游请求头注入隔离后的场景身份 Cookie 与认证头；
 * 只要画板绑定了 identityId，就剥离浏览器自带 Cookie、Authorization 及其他身份已声明的认证头，
 * 防止父域共享 Cookie 或旧身份 Authorization 残留串号。
 * @param {Record<string, any>} headers
 * @param {any} identitySession
 * @param {any} [service]
 * @param {any} [cookieHooks]
 */
export function applyIdentityToUpstreamHeaders(headers, identitySession, service = null, cookieHooks = null) {
  if (cookieHooks?.observeMainRequestCookie && typeof headers.cookie === 'string') {
    cookieHooks.observeMainRequestCookie(headers.cookie);
  }
  if (!identitySession && cookieHooks?.mergeInheritedCookies) {
    const merged = cookieHooks.mergeInheritedCookies(headers.cookie);
    if (merged) headers.cookie = merged;
  }
  if (identitySession) {
    delete headers.authorization;
    delete headers['proxy-authorization'];
    for (const name of identitySession.managedHeaderNames ?? []) {
      delete headers[name];
    }
    if (identitySession.cookieHeader) {
      headers.cookie = identitySession.cookieHeader;
    } else {
      delete headers.cookie;
    }
  }
  for (const [name, value] of service?.upstreamHeaders ?? []) {
    headers[name] = value;
  }
  if (identitySession) {
    for (const [name, value] of identitySession.headers ?? []) {
      headers[name] = value;
    }
  }
  return headers;
}

/**
 * 画板重新加载主 HTML 文档时重置该画板的 skipFirst/times Mock 命中计数。
 * @param {any} request
 * @param {number} status
 * @param {boolean} isHtml
 * @param {boolean} readOnly
 * @param {any} boardContext
 */
export function resetMockHitsOnHtmlNavigation(request, status, isHtml, readOnly, boardContext) {
  if (!isHtml || status < 200 || status >= 300 || !boardContext?.resetMockHits) return;
  const fetchDest = request.headers['sec-fetch-dest'];
  const isMainDocLoad = fetchDest === 'document' || fetchDest === 'iframe' ||
    (!fetchDest && readOnly && request.headers['x-requested-with'] !== 'XMLHttpRequest');
  if (isMainDocLoad) boardContext.resetMockHits();
}

const MAX_SHORT_CIRCUIT_DRAIN_BYTES = 256 * 1024;
const SHORT_CIRCUIT_DRAIN_TIMEOUT_MS = 1000;

/**
 * POST/PUT/PATCH 等带请求体的请求被模拟规则短路时，安全排空已暂停的请求流；
 * 若请求体超限或超时未完成，则标记关闭连接，防止 HTTP/1.1 Keep-Alive 复用时发生帧错位。
 * @param {any} request
 * @param {{ maxBytes?: number, timeoutMs?: number }} [options]
 * @returns {Promise<{ closeConnection: boolean }>}
 */
function drainRequestForShortCircuit(request, { maxBytes = MAX_SHORT_CIRCUIT_DRAIN_BYTES, timeoutMs = SHORT_CIRCUIT_DRAIN_TIMEOUT_MS } = {}) {
  if (!request || request.complete || request.readableEnded || request.destroyed) {
    return Promise.resolve({ closeConnection: false });
  }
  return new Promise(resolve => {
    let settled = false;
    let total = 0;
    /** @param {boolean} closeConnection */
    const finish = closeConnection => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.off('data', onData);
      request.off('end', onEnd);
      request.off('error', onClose);
      request.off('close', onClose);
      resolve({ closeConnection });
    };
    /** @param {Buffer} chunk */
    const onData = chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        request.pause();
        finish(true);
      }
    };
    const onEnd = () => finish(false);
    const onClose = () => finish(!request.complete);
    const timer = setTimeout(() => {
      request.pause();
      finish(true);
    }, timeoutMs);
    timer.unref?.();
    request.on('data', onData);
    request.once('end', onEnd);
    request.once('error', onClose);
    request.once('close', onClose);
    request.resume();
  });
}

/** @param {number} ms */
function clampDelay(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return Math.min(MAX_MOCK_DELAY_MS, Math.round(ms));
}

/** @param {number} ms @param {any} response */
async function waitDelay(ms, response) {
  const wait = clampDelay(ms);
  if (wait <= 0) return !response.destroyed;
  const controller = new AbortController();
  const onClose = () => controller.abort();
  response.once('close', onClose);
  try {
    await delay(wait, undefined, { signal: controller.signal });
    return !response.destroyed;
  } catch {
    return false;
  } finally {
    response.off('close', onClose);
  }
}

/**
 * 代理转发前检查并执行可短路模拟规则（replace / fault:disconnect / fault:http-error / fault:business-error / fault:delay）。
 * @param {any} request
 * @param {any} response
 * @param {string} upstreamPath
 * @param {any} mockProfile
 * @param {Record<string, any>} [options]
 */
export async function handlePreUpstreamMock(request, response, upstreamPath, mockProfile, options = {}) {
  if (!mockProfile) return { matched: false, handled: false, rule: null };
  const rule = matchMockRule(mockProfile, { method: request.method, url: upstreamPath }, {
    hitTracker: options?.hitTracker ?? null,
    boardId: options?.boardId ?? null,
  });
  if (!rule) return { matched: false, handled: false, rule: null };

  const mockTag = `${mockProfile.id}/${rule.id}`;

  if (rule.mode === 'replace') {
    const [alive, drain] = await Promise.all([
      waitDelay(rule.delayMs, response),
      drainRequestForShortCircuit(request),
    ]);
    if (!alive) return { matched: true, handled: true, rule };
    const status = rule.status ?? 200;
    const { headers: rawHeaders, payload } = serializeMockBody(rule.body, rule.headers);
    /** @type {Record<string, any>} */
    const headers = { ...rawHeaders, 'x-miyoo-mock': mockTag };
    if (drain.closeConnection) headers.connection = 'close';
    response.writeHead(status, headers);
    response.end(request.method === 'HEAD' ? undefined : payload);
    return { matched: true, handled: true, rule };
  }

  if (rule.mode === 'fault') {
    const fault = rule.fault ?? 'http-error';
    if (fault === 'disconnect') {
      const alive = await waitDelay(rule.delayMs, response);
      if (!alive) return { matched: true, handled: true, rule };
      if (!response.destroyed) response.destroy();
      if (request.socket && !request.socket.destroyed) request.socket.destroy();
      return { matched: true, handled: true, rule };
    }
    if (fault === 'http-error') {
      const [alive, drain] = await Promise.all([
        waitDelay(rule.delayMs, response),
        drainRequestForShortCircuit(request),
      ]);
      if (!alive) return { matched: true, handled: true, rule };
      const status = rule.status ?? 500;
      const body = rule.body !== undefined ? rule.body : { error: 'MOCK_HTTP_ERROR', status };
      const { headers: rawHeaders, payload } = serializeMockBody(body, rule.headers);
      /** @type {Record<string, any>} */
      const headers = { ...rawHeaders, 'x-miyoo-mock': mockTag };
      if (drain.closeConnection) headers.connection = 'close';
      response.writeHead(status, headers);
      response.end(request.method === 'HEAD' ? undefined : payload);
      return { matched: true, handled: true, rule };
    }
    if (fault === 'business-error') {
      const [alive, drain] = await Promise.all([
        waitDelay(rule.delayMs, response),
        drainRequestForShortCircuit(request),
      ]);
      if (!alive) return { matched: true, handled: true, rule };
      const status = rule.status ?? 200;
      const body = rule.body !== undefined
        ? rule.body
        : {
            code: rule.businessCode ?? -1,
            message: typeof rule.businessMessage === 'string' && rule.businessMessage ? rule.businessMessage : '模拟业务错误',
            data: null,
          };
      const { headers: rawHeaders, payload } = serializeMockBody(body, rule.headers);
      /** @type {Record<string, any>} */
      const headers = { ...rawHeaders, 'x-miyoo-mock': mockTag };
      if (drain.closeConnection) headers.connection = 'close';
      response.writeHead(status, headers);
      response.end(request.method === 'HEAD' ? undefined : payload);
      return { matched: true, handled: true, rule };
    }
    // fault === 'delay'：已等待 delayMs，继续透明转发给真实上游。
    const alive = await waitDelay(rule.delayMs, response);
    if (!alive) return { matched: true, handled: true, rule };
    return { matched: true, handled: false, rule, mockTag };
  }

  // mode === 'patch'：继续请求真实上游，拿到响应后再做深层字段覆盖。
  return { matched: true, handled: false, rule, mockTag };
}

/**
 * 代理收到真实上游响应后，对 patch 规则做深层字段覆盖（含可选延迟与状态/响应头覆盖）。
 * @param {any} params
 */
export async function applyPostUpstreamMock({ rule, mockTag, status, headers, rawBuffer, encoding, decompress, response }) {
  if (!rule || rule.mode !== 'patch') return null;
  const alive = await waitDelay(rule.delayMs, response);
  if (!alive) return { aborted: true };
  let decoded;
  try {
    decoded = decompress(rawBuffer, encoding);
  } catch {
    decoded = null;
  }
  const nextStatus = rule.status ?? status;
  /** @type {Record<string, any>} */
  const nextHeaders = { ...headers };
  if (rule.headers && typeof rule.headers === 'object') {
    for (const [k, v] of Object.entries(rule.headers)) {
      nextHeaders[k.toLowerCase()] = String(v);
    }
  }
  nextHeaders['x-miyoo-mock'] = mockTag;
  if (!decoded) {
    return { status: nextStatus, headers: nextHeaders, payload: rawBuffer };
  }
  let parsed;
  try {
    parsed = JSON.parse(decoded.toString('utf8'));
  } catch {
    return { status: nextStatus, headers: nextHeaders, payload: rawBuffer };
  }
  const patched = applyDeepPatch(parsed, rule.patch, rule.unset);
  const payload = Buffer.from(JSON.stringify(patched), 'utf8');
  nextHeaders['content-type'] = nextHeaders['content-type'] || 'application/json; charset=utf-8';
  nextHeaders['content-length'] = String(payload.length);
  nextHeaders['cache-control'] = 'no-store';
  for (const name of ['content-encoding', 'etag', 'last-modified', 'content-md5', 'digest', 'accept-ranges']) {
    delete nextHeaders[name];
  }
  return { status: nextStatus, headers: nextHeaders, payload };
}

/**
 * 以零延迟流式旁路采集真实 API 响应，写入脱敏流量环形缓冲区。
 * @param {any} result
 * @param {any} ctx
 */
export function tapTrafficResponse(result, { traffic, boardId, serviceId, method, url, status, headers, decompress }) {
  if (!traffic) return;
  const contentType = String(headers['content-type'] ?? '');
  if (!/\b(?:json|text\/plain|xml)\b/i.test(contentType)) return;
  const encoding = (headers['content-encoding'] ?? '').trim().toLowerCase();
  if (encoding && !['identity', 'gzip', 'x-gzip', 'br', 'deflate'].includes(encoding)) return;
  const maxBytes = 512 * 1024;
  /** @type {Buffer[]} */
  const chunks = [];
  let total = 0;
  let overflow = false;
  result.on('data', /** @param {Buffer} chunk */ chunk => {
    if (overflow) return;
    total += chunk.length;
    if (total > maxBytes) {
      overflow = true;
      chunks.length = 0;
      return;
    }
    chunks.push(chunk);
  });
  result.once('end', () => {
    if (overflow) return;
    try {
      const raw = Buffer.concat(chunks);
      const bodyBuffer = decompress(raw, encoding) ?? raw;
      traffic.record({ boardId, serviceId, method, url, status, headers, bodyBuffer });
    } catch { /* 采集失败不影响真实响应。 */ }
  });
}
