// @ts-check
import { createHash } from 'node:crypto';
import { buildScenarioProxyContext } from '../proxy-snapshot/proxy-scenarios.mjs';
import { acquirePublicProxyUpgrade, rejectUpgradeSocket, verifyProxyUpgradeSession } from './public-auth.mjs';
import { checkPublicProxyWsWriteGate, isScenarioOnlyContext } from './public-proxy-policy.mjs';

/** @param {unknown} value @returns {string} */
function tokenDigest(value) {
  return typeof value === 'string' && value
    ? createHash('sha256').update(value, 'utf8').digest('hex')
    : '';
}

/** @param {any} projectConfig @returns {string} */
function projectTokenPair(projectConfig) {
  return `${tokenDigest(projectConfig?.viewToken)}:${tokenDigest(projectConfig?.reviewToken)}`;
}

/**
 * 追踪活跃公网 WebSocket 连接，支持登出、口令轮换/配置重载与项目卸载时精确断开存量连接。
 * 内存仅保存口令 SHA-256 摘要，绝不驻留明文 Token。
 */
export function createPublicWsRegistry() {
  /** @type {Map<any, { socket: any, slug: string | null, visitorKey: string | null, tokenPair: string }>} */
  const entries = new Map();

  /**
   * @param {any} socket
   * @param {{ slug?: string | null, visitorKey?: string | null, projectConfig?: any }} [meta]
   */
  function track(socket, { slug = null, visitorKey = null, projectConfig = null } = {}) {
    if (!socket || socket.destroyed) return () => {};
    const record = {
      socket,
      slug: slug ?? null,
      visitorKey: visitorKey ?? null,
      tokenPair: projectTokenPair(projectConfig),
    };
    entries.set(socket, record);
    const untrack = () => entries.delete(socket);
    socket.once('close', untrack);
    return untrack;
  }

  /** @param {(record: { socket: any, slug: string | null, visitorKey: string | null, tokenPair: string }) => boolean} predicate */
  function disconnectMatching(predicate) {
    let closed = 0;
    for (const [socket, record] of [...entries]) {
      if (!predicate(record)) continue;
      entries.delete(socket);
      try {
        if (!socket.destroyed) socket.destroy();
      } catch { /* socket 已进入销毁态时忽略 */ }
      closed += 1;
    }
    return closed;
  }

  return {
    track,
    size: () => entries.size,
    /** @param {string} slug @param {string | null | undefined} visitorKey */
    disconnectVisitor: (slug, visitorKey) => {
      if (!visitorKey) return 0;
      return disconnectMatching(record => record.slug === slug && record.visitorKey === visitorKey);
    },
    /** @param {string} slug */
    disconnectProject: slug => disconnectMatching(record => record.slug === slug),
    /** @param {string} slug @param {any} projectConfig */
    disconnectStale: (slug, projectConfig) => {
      const currentPair = projectTokenPair(projectConfig);
      return disconnectMatching(record => record.slug === slug && record.tokenPair !== currentPair);
    },
    closeAll: () => disconnectMatching(() => true),
  };
}

/** @param {any} socket */
function isUsableSocket(socket) {
  return Boolean(socket && !socket.destroyed && !socket.readableEnded && socket.writable);
}

/** @param {unknown} url */
function extractUpgradePathname(url) {
  return typeof url === 'string' && url.startsWith('/') && !url.startsWith('//') && !/[\\#]/.test(url)
    ? url.split('?', 1)[0]
    : null;
}

/**
 * 本机模式代理子域 WebSocket Upgrade 同源握手校验（防 CSWSH 跨站劫持与测试号凭据泄漏）：
 * 只要携带浏览器 `Origin` 或 `Sec-Fetch-Site` 头，就必须严格满足 `Origin === expectedOrigin`
 * 且禁止 `cross-site` / `same-site` 等非 `same-origin` 来源，违例一律 403。
 * @param {{ request: { headers?: Record<string, unknown> }, socket: unknown, expectedOrigin?: string | null }} opts
 * @returns {boolean}
 */
export function verifyLocalProxyUpgradeOrigin({ request, socket, expectedOrigin = null }) {
  const headers = request?.headers ?? {};
  const origin = headers.origin;
  const fetchSite = headers['sec-fetch-site'];
  if (origin === undefined && fetchSite === undefined) {
    return true;
  }
  if (fetchSite !== undefined && fetchSite !== 'same-origin') {
    rejectUpgradeSocket(socket, 403);
    return false;
  }
  if (!expectedOrigin || typeof origin !== 'string' || origin !== expectedOrigin) {
    rejectUpgradeSocket(socket, 403);
    return false;
  }
  return true;
}

/**
 * 统一处理 HTTP Upgrade 请求；在 public-review 模式下执行五步安全门控：
 * 1) 仅放行 p-- / b-- 且非 static 上游；
 * 2) Origin 严格同源校验（缺失或跨源均 403 防 CSWSH）；
 * 3) 会话验签 + 角色写门控（writePolicy / viewerWritePolicy）；
 * 4) 单 IP wsConcurrent 并发限流（超限 429）；
 * 5) 访客隔离 Jar 注入 + 剥离内部 Cookie + 101 响应 Set-Cookie Vault 拦截，并登记登出/轮换清理句柄。
 * @param {any} params
 */
export async function handleWsUpgradeRequest({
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
}) {
  const hostMatch = boundNetwork ? boundNetwork.matchHost(request.headers.host ?? '') : { kind: 'invalid' };
  const allowedKinds = network.isPublicReview ? ['flat-service', 'flat-board'] : ['multi-proxy', 'flat-service', 'flat-board'];
  if (!release || !allowedKinds.includes(hostMatch.kind) || !isUsableSocket(socket)) {
    return socket.destroy();
  }
  upgrades.add(socket);
  socket.once('close', () => upgrades.delete(socket));
  socket.once('end', () => socket.destroy());
  socket.on('error', () => socket.destroy());

  let releaseWs = null;
  try {
    const rt = await resolveRuntimeForProxyHost(hostMatch);
    if (!rt) return network.isPublicReview ? rejectUpgradeSocket(socket, 401) : socket.destroy();
    if (!isUsableSocket(socket)) return socket.destroy();

    const projectConfig = network.isPublicReview ? (cloudConfig.projects.get(rt.meta.slug) ?? null) : null;
    if (network.isPublicReview) {
      wsRegistry?.disconnectStale?.(rt.meta.slug, projectConfig);
    }
    const publicSession = network.isPublicReview
      ? verifyProxyUpgradeSession({
          request,
          socket,
          slug: rt.meta.slug,
          projectConfig,
          globalSecret: cloudConfig.sessionSecret,
        })
      : null;
    if (network.isPublicReview && !publicSession) return;

    rt.lastActivity = Date.now();
    const { routing } = await rt.load();
    const resolved = resolveProxyTarget(routing, hostMatch.canonicalHost, rt.events.previews.active());
    if ((resolved.kind !== 'main' && resolved.kind !== 'preview') || resolved.service.upstreamType === 'static' || !isUsableSocket(socket)) {
      return socket.destroy();
    }

    if (!network.isPublicReview) {
      if (!verifyLocalProxyUpgradeOrigin({
        request,
        socket,
        expectedOrigin: resolved.service.proxyOrigin,
      })) {
        return;
      }
      const identitySession = resolved.identityId && rt.identityStore
        ? rt.identityStore.prepareUpstream(resolved.identityId, routing.profileIdentities)
        : null;
      wsRegistry?.track?.(socket, { slug: rt.meta.slug });
      return proxyUpgrade(request, socket, head, resolved.service, routing?.policy, identitySession);
    }

    const pathname = extractUpgradePathname(request.url);
    if (!pathname) {
      return rejectUpgradeSocket(socket, 400, 'Bad Request');
    }
    if (!publicSession) return;
    const isScenarioOnly = isScenarioOnlyContext({
      isPublicReview: true,
      service: resolved.service,
      effectiveIdentityId: resolved?.identityId || resolved?.service?.defaultIdentity || null,
    });
    const writeGate = checkPublicProxyWsWriteGate({
      service: resolved.service,
      pathname,
      role: publicSession.role,
      isScenarioOnly,
    });
    if (!writeGate.allowed) {
      return rejectUpgradeSocket(socket, writeGate.status ?? 403);
    }

    releaseWs = acquirePublicProxyUpgrade({
      request,
      socket,
      expectedOrigin: resolved.service.proxyOrigin,
      rateLimiter,
      trustProxy: cloudConfig?.trustProxy !== false,
    });
    if (!releaseWs) return;

    const scenarioCtx = buildScenarioProxyContext({
      resolved,
      routing,
      identityStore: rt.identityStore,
      traffic: null,
      publicSession,
      isPublicReview: true,
    });
    wsRegistry?.track?.(socket, {
      slug: rt.meta.slug,
      visitorKey: publicSession.visitorKey,
      projectConfig,
    });
    proxyUpgrade(
      request,
      socket,
      head,
      resolved.service,
      routing?.policy,
      scenarioCtx.identitySession,
      {
        recordSetCookies: scenarioCtx.recordSetCookies,
        filterSetCookies: scenarioCtx.filterSetCookies,
      },
    );
  } catch {
    releaseWs?.();
    socket.destroy();
  }
}
