// @ts-check
import { proxyRequest, proxyUpgrade, resolveProxyBoardContext, resolveProxyTarget } from '../proxy-snapshot/proxy.mjs';
import { buildScenarioProxyContext } from '../proxy-snapshot/proxy-scenarios.mjs';
import { handleLegacyProxyRedirect } from '../security-public/public-host.mjs';
import { authorizePublicProxyHttp } from '../security-public/public-proxy-policy.mjs';
import { handleWsUpgradeRequest } from '../security-public/public-ws-upgrade.mjs';

const FORBIDDEN_PROXY_API_PATH_RE = /^\/api\/(?:annotations\/media|open-external|board-snapshot|snapshot-(?:image|asset)|status|shutdown)$|^\/api\/(?:projects|changes|previews|boards|services|identities|mocks|component-library|requirement-board)(?:\/|$)|^\/[a-z0-9-]+\/api\/(?:boards\/|services(?:\/|$)|identities(?:\/|$)|mocks(?:\/|$)|component-library(?:\/|$)|requirement-board(?:\/|$)|snapshot-(?:image|asset)$|project-icon$)/;

/**
 * 创建 HTTP Host 反向代理与 WebSocket Upgrade 统一入口分发器
 * @param {{
 *   network: any,
 *   cloudConfig: any,
 *   rateLimiter: any,
 *   frames: any,
 *   wsRegistry: any,
 *   resolveRuntimeForProxyHost: (hostMatch: any) => Promise<any>,
 *   resolveRuntimeForLegacyHost: (hostProjectId: string | null | undefined) => Promise<any>,
 *   getBoundNetwork: () => any,
 *   getHost: () => string | undefined,
 *   getRelease: () => any,
 *   touchActivity: () => void,
 *   send: import('./server-types-b.d.mts').SendFn,
 *   json: import('./server-types-b.d.mts').JsonFn,
 *   options?: Record<string, any>,
 * }} deps
 */
export function createServerProxyDispatcher(deps) {
  const {
    network, cloudConfig, rateLimiter, frames, wsRegistry,
    resolveRuntimeForProxyHost, resolveRuntimeForLegacyHost,
    getBoundNetwork, getHost, getRelease, touchActivity,
    send, json, options = {},
  } = deps;
  /** @type {Set<any>} */
  const proxyResponses = new Set();
  /** @type {Set<any>} */
  const upgrades = new Set();

  /**
   * 处理非主画布域名的反向代理 HTTP 请求
   * @param {{ request: any, response: any, hostMatch: any, pathname: string, reqUrl: string }} ctx
   */
  async function dispatchProxyHttpRequest({ request, response, hostMatch, pathname, reqUrl }) {
    const boundNetwork = getBoundNetwork();
    const host = getHost();
    touchActivity();
    if (FORBIDDEN_PROXY_API_PATH_RE.test(pathname)) {
      return send(response, 421, `Host 不匹配，请使用 ${boundNetwork.origin}`);
    }
    if (hostMatch.kind === 'legacy-proxy') {
      return handleLegacyProxyRedirect({
        request, response, hostMatch, network, host, boundNetwork, resolveRuntimeForLegacyHost, send,
      });
    }
    proxyResponses.add(response);
    response.once('close', () => proxyResponses.delete(response));
    try {
      const rt = await resolveRuntimeForProxyHost(hostMatch);
      if (!rt) {
        return send(
          response,
          network.isPublicReview ? 401 : 421,
          network.isPublicReview ? '请先通过项目口令验证' : `Host 不匹配，请使用 ${boundNetwork.origin}`,
        );
      }
      const publicSession = network.isPublicReview
        ? authorizePublicProxyHttp({
            request,
            response,
            slug: rt.meta.slug,
            projectConfig: cloudConfig.projects.get(rt.meta.slug) ?? null,
            globalSecret: cloudConfig.sessionSecret,
            rateLimiter,
            trustProxy: cloudConfig.trustProxy !== false,
            send,
            json,
          })
        : null;
      if (network.isPublicReview && !publicSession) return;
      rt.lastActivity = Date.now();
      const loaded = await rt.load();
      const { routing } = loaded;
      const resolved = resolveProxyTarget(routing, hostMatch.canonicalHost, rt.events.previews.active());
      if (resolved.kind === 'preview-offline') return send(response, 503, '预览未登记或已下线');
      if (resolved.kind === 'invalid') return send(response, 421, `Host 不匹配，请使用 ${boundNetwork.origin}`);

      const resolvedBoardContext = resolveProxyBoardContext(
        loaded, resolved.service, resolved.preview, reqUrl, request.headers.referer, resolved.board?.id,
      );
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
        ...(options.proxyFirstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: options.proxyFirstByteTimeoutMs } : {}),
        isPublicReview: network.isPublicReview,
        cssCache: rt.cssCache,
        frames,
        /** @param {string} id @param {Record<string, string> | null} [override] */
        resolveFrame: (id, override = null) => resolveProxyBoardContext(loaded, resolved.service, resolved.preview, reqUrl, null, id, override),
        /** @param {string} serviceId */
        onOversized: serviceId => rt.events.markOversized(serviceId),
        /** @param {string} serviceId @param {boolean} includeShared @param {any} meta */
        onAuthChanged: (serviceId, includeShared, meta) => (
          meta?.isolatedBoardId
            ? rt.snapshots.invalidateBoard?.(meta.isolatedBoardId)
            : rt.snapshots.notifyAuthChanged?.(serviceId, includeShared)
        ),
      };
      return proxyRequest(request, response, resolved.service, routing, boardContext);
    } catch {
      if (response.headersSent) return response.destroy();
      return send(response, 502, '无法加载代理服务');
    }
  }

  /** @param {import('node:http').Server} server */
  function attachUpgradeHandler(server) {
    server.on('upgrade', (request, socket, head) => {
      void handleWsUpgradeRequest({
        request,
        socket,
        head,
        boundNetwork: getBoundNetwork(),
        release: getRelease(),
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
  }

  function closeAll() {
    for (const response of proxyResponses) response.destroy();
    proxyResponses.clear();
    wsRegistry.closeAll();
    for (const socket of upgrades) socket.destroy();
    upgrades.clear();
  }

  return { dispatchProxyHttpRequest, attachUpgradeHandler, closeAll };
}
