// @ts-check
import {
  isFlatBoardSubdomainLabel,
  parseFlatServiceSubdomainLabel,
} from '@miyoo/schema/board-subdomain';
import { disposeQuietly } from '@miyoo/schema/errors';
import { CANVAS_HOSTNAME } from '../kernel/control.mjs';

const VALID_SERVER_MODES = new Set(['local', 'public-review']);
const VALID_PROTOCOLS = new Set(['http', 'https']);
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const HOST_HEADER_RE = /^([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::(\d{1,5}))?$/;

const labelBase = '(?!xn-)[a-z0-9]+(?:-[a-z0-9]+)*';
const labelDotPattern = `(?=[a-z0-9-]{2,30}\\.)${labelBase}`;
const labelDashPattern = `(?=[a-z0-9-]{2,30}--)${labelBase}`;
const slugLabelPattern = `(?=[a-z0-9-]{2,24})${labelBase}`;
const boardLabelPattern = 'b--[a-z0-9]+(?:-[a-z0-9]+)*(?:--[0-9a-f]{10})?';

const MULTI_PROXY_PREFIX_RE = new RegExp(
  `^(?:(?<boardLabel>${boardLabelPattern})\\.)?(?:(?<previewId>${labelDotPattern})\\.)?(?<service>${labelDotPattern})\\.(?<slug>${slugLabelPattern})$`,
);
const LEGACY_PROXY_PREFIX_RE = new RegExp(
  `^(?:(?<previewId>${labelDotPattern})\\.)?(?<service>${labelDashPattern})--(?<projectId>${labelBase})$`,
);

/** @param {unknown} raw @returns {string} */
function normalizeBaseDomain(raw) {
  const value = String(raw ?? CANVAS_HOSTNAME).trim().toLowerCase().replace(/\.+$/, '');
  if (!value || value.length > 253 || value.includes('..')) {
    throw new Error(`MIYOO_BASE_DOMAIN 无效: ${raw}`);
  }
  const labels = value.split('.');
  if (labels.some(label => !DNS_LABEL_RE.test(label))) {
    throw new Error(`MIYOO_BASE_DOMAIN 格式无效: ${raw}`);
  }
  return value;
}

/** @param {unknown} raw @returns {'http' | 'https'} */
function normalizeProtocol(raw) {
  const value = String(raw ?? 'http').trim().toLowerCase().replace(/:$/, '');
  if (!VALID_PROTOCOLS.has(value)) {
    throw new Error(`MIYOO_PUBLIC_PROTOCOL 仅支持 http 或 https: ${raw}`);
  }
  return /** @type {'http' | 'https'} */ (value);
}

/** @param {unknown} raw @returns {'local' | 'public-review'} */
function normalizeServerMode(raw) {
  const value = String(raw ?? 'local').trim().toLowerCase();
  if (!VALID_SERVER_MODES.has(value)) {
    throw new Error(`MIYOO_SERVER_MODE 仅支持 local 或 public-review: ${raw}`);
  }
  return /** @type {'local' | 'public-review'} */ (value);
}

/** @param {unknown} raw @returns {string} */
function normalizeBindHost(raw) {
  const value = String(raw ?? '127.0.0.1').trim();
  if (!value || /[\s/\\]/.test(value)) {
    throw new Error(`MIYOO_BIND_HOST 无效: ${raw}`);
  }
  return value;
}

/**
 * 严格解析对外端口参数（1–65535 十进制整数）。
 * @param {unknown} raw
 * @param {string} [sourceLabel]
 * @returns {number | undefined}
 */
export function parsePublicPort(raw, sourceLabel = 'publicPort') {
  if (raw === undefined || raw === null) return undefined;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`${sourceLabel} 无效（须为 1–65535 整数）: ${raw}`);
  }
  const parsed = Number(text);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`${sourceLabel} 无效（须为 1–65535 整数）: ${raw}`);
  }
  return parsed;
}

/**
 * 解析服务端网络、协议、基域与运行模式参数，消除硬编码 http:// 与 :boundPort。
 * @param {Record<string, any>} [options]
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 */
export function resolveServerNetworkConfig(options = {}, env = process.env) {
  const serverMode = normalizeServerMode(
    options.serverMode !== undefined ? options.serverMode : (env.MIYOO_SERVER_MODE?.trim() || 'local'),
  );
  const publicProtocol = normalizeProtocol(
    options.publicProtocol !== undefined ? options.publicProtocol : (env.MIYOO_PUBLIC_PROTOCOL?.trim() || 'http'),
  );
  const baseDomain = normalizeBaseDomain(
    options.baseDomain !== undefined ? options.baseDomain : (env.MIYOO_BASE_DOMAIN?.trim() || CANVAS_HOSTNAME),
  );
  const bindHost = normalizeBindHost(
    options.bindHost !== undefined ? options.bindHost : (env.MIYOO_BIND_HOST?.trim() || '127.0.0.1'),
  );
  const hasOptionPort = options.publicPort !== undefined && options.publicPort !== null;
  const envPublicPort = env.MIYOO_PUBLIC_PORT?.trim();
  const publicPort = hasOptionPort
    ? parsePublicPort(options.publicPort, 'publicPort')
    : (envPublicPort ? parsePublicPort(envPublicPort, 'MIYOO_PUBLIC_PORT') : undefined);
  const isPublicReview = serverMode === 'public-review';
  const useFlatSubdomains = isPublicReview || baseDomain !== CANVAS_HOSTNAME || publicProtocol === 'https';

  /** @param {number} boundPort */
  function bind(boundPort) {
    const defaultPort = publicProtocol === 'https' ? 443 : 80;
    const effectivePort = publicPort !== undefined
      ? publicPort
      : (publicProtocol === 'https' || baseDomain !== CANVAS_HOSTNAME ? defaultPort : boundPort);
    const omitPort = effectivePort === defaultPort;
    const portSuffix = omitPort ? '' : `:${effectivePort}`;
    const host = `${baseDomain}${portSuffix}`;
    const origin = `${publicProtocol}://${host}`;
    const suffix = `.${baseDomain}`;

    /** @param {unknown} rawHost */
    function matchHost(rawHost) {
      if (typeof rawHost !== 'string' || !rawHost) return { kind: 'invalid' };
      const match = HOST_HEADER_RE.exec(rawHost);
      if (!match) return { kind: 'invalid' };
      const hostname = match[1];
      if (hostname.includes('..')) return { kind: 'invalid' };
      const portStr = match[2] ?? '';
      if (omitPort) {
        if (portStr !== '' && portStr !== String(defaultPort)) return { kind: 'invalid' };
      } else if (portStr !== String(effectivePort)) {
        return { kind: 'invalid' };
      }
      if (hostname === baseDomain) {
        return { kind: 'main', hostname, canonicalHost: host };
      }
      if (!hostname.endsWith(suffix)) return { kind: 'invalid' };
      const prefix = hostname.slice(0, -suffix.length);
      if (!prefix) return { kind: 'invalid' };
      const canonicalHost = `${hostname}${portSuffix}`;

      if (useFlatSubdomains) {
        if (prefix.includes('.')) return { kind: 'invalid' };
        const flatService = parseFlatServiceSubdomainLabel(prefix);
        if (flatService) {
          return {
            kind: 'flat-service',
            label: prefix,
            serviceId: flatService.serviceId,
            slug: flatService.slug,
            hostname,
            canonicalHost,
          };
        }
        if (isFlatBoardSubdomainLabel(prefix)) {
          return {
            kind: 'flat-board',
            label: prefix,
            hostname,
            canonicalHost,
          };
        }
        return { kind: 'invalid' };
      }

      const multi = MULTI_PROXY_PREFIX_RE.exec(prefix);
      if (multi?.groups) {
        return {
          kind: 'multi-proxy',
          boardLabel: multi.groups.boardLabel ?? null,
          previewId: multi.groups.previewId ?? null,
          service: multi.groups.service,
          slug: multi.groups.slug,
          hostname,
          canonicalHost,
        };
      }
      if (!isPublicReview) {
        const legacy = LEGACY_PROXY_PREFIX_RE.exec(prefix);
        if (legacy?.groups && legacy.groups.projectId.length >= 2 && legacy.groups.projectId.length <= 30) {
          return {
            kind: 'legacy-proxy',
            previewId: legacy.groups.previewId ?? null,
            service: legacy.groups.service,
            projectId: legacy.groups.projectId,
            hostname,
            canonicalHost,
          };
        }
      }
      return { kind: 'invalid' };
    }

    /**
     * @param {string} baseSources
     * @param {string | undefined | null} slug
     */
    function buildFrameSrcCsp(baseSources, slug) {
      if (useFlatSubdomains) return baseSources || "'none'";
      const projectProxyWildcard = slug && host ? `${publicProtocol}://*.${slug}.${host}` : null;
      if (!projectProxyWildcard) return baseSources || "'none'";
      return baseSources === "'none'" ? projectProxyWildcard : `${baseSources} ${projectProxyWildcard}`;
    }

    return {
      host,
      origin,
      effectivePort,
      omitPort,
      defaultPort,
      matchHost,
      buildFrameSrcCsp,
    };
  }

  return {
    serverMode,
    isPublicReview,
    baseDomain,
    publicProtocol,
    bindHost,
    publicPort,
    useFlatSubdomains,
    bind,
  };
}

/**
 * 维护公网单层画板隔离子域（b--<hash12> -> slug）的 O(1) 内存路由索引。
 */
export function createFlatBoardRouteIndex() {
  /** @type {Map<string, string>} */
  const routes = new Map();
  return {
    /** @param {string} slug @param {any} routing */
    sync(slug, routing) {
      for (const [label, owner] of routes) {
        if (owner === slug) routes.delete(label);
      }
      for (const label of routing?.flatBoardsByLabel?.keys?.() ?? []) routes.set(label, slug);
    },
    /**
     * @param {any} hostMatch
     * @param {{ projectsBySlug: Map<string, any>, getOrLoadRuntime: (meta: any) => Promise<any>, syncRegistry: () => Promise<any>, allowRegistrySync: boolean }} ctx
     */
    async resolveSlug(hostMatch, { projectsBySlug, getOrLoadRuntime, syncRegistry, allowRegistrySync }) {
      if (hostMatch?.slug) return hostMatch.slug;
      if (hostMatch?.kind !== 'flat-board') return null;
      let slug = routes.get(hostMatch.label) ?? null;
      if (slug) return slug;
      if (allowRegistrySync) await syncRegistry();
      for (const meta of projectsBySlug.values()) {
        const rt = await getOrLoadRuntime(meta);
        await disposeQuietly(rt.load());
        slug = routes.get(hostMatch.label) ?? null;
        if (slug) return slug;
      }
      return null;
    },
  };
}

/**
 * 处理本机历史 `<service>--<projectId>` 代理子域的 302 迁移重定向。
 * @param {any} params
 */
export async function handleLegacyProxyRedirect({
  request, response, hostMatch, network, host, boundNetwork, resolveRuntimeForLegacyHost, send,
}) {
  if (!['GET', 'HEAD'].includes(request.method)) {
    return send(response, 421, `Host 不匹配，请使用 ${boundNetwork.origin}`);
  }
  if (typeof request.url !== 'string' || !request.url.startsWith('/') || request.url.startsWith('//') || /[\\#\r\n]/.test(request.url)) {
    return send(response, 400, '请求路径无效');
  }
  try {
    const rt = await resolveRuntimeForLegacyHost(hostMatch.projectId);
    if (!rt) return send(response, 421, `Host 不匹配，请使用 ${boundNetwork.origin}`);
    rt.lastActivity = Date.now();
    const loaded = await rt.load();
    const serviceSummary = loaded.routing?.summary?.services?.find(
      /** @param {any} item */ item => item.id === hostMatch.service && item.proxy !== false,
    );
    if (!serviceSummary?.proxyOrigin) {
      return send(response, 421, `Host 不匹配，请使用 ${boundNetwork.origin}`);
    }
    const targetOrigin = hostMatch.previewId
      ? `${network.publicProtocol}://${hostMatch.previewId}.${serviceSummary.id}.${rt.meta.slug}.${host}`
      : serviceSummary.proxyOrigin;
    response.writeHead(302, { Location: targetOrigin + request.url });
    return response.end();
  } catch {
    if (response.headersSent) return response.destroy();
    return send(response, 502, '无法加载代理服务');
  }
}
