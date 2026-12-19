import { readFile } from 'node:fs/promises';
import { lookup } from 'node:dns';
import { isIP } from 'node:net';
import path from 'node:path';
import { isValidSlug } from './project-location.mjs';
import { isBlockedIp } from './snapshot-image.mjs';

const SERVICE_ID_RE = /^(?!xn-)[a-z0-9]+(?:-[a-z0-9]+)*$/;
const RESERVED_SERVICE_IDS = new Set(['canvas', 'www', 'api', 'miyoo']);
const VALID_WRITE_POLICIES = new Set(['block', 'allow-auth', 'allow-all']);
const PLACEHOLDER_SECRET_RE = /^<[^>]+>$/;
export const MIN_SESSION_SECRET_LENGTH = 16;
const MIN_MEDIA_BYTES = 1024;
const BLOCKED_REMOTE_HOSTS = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
]);
const BLOCKED_REMOTE_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validServiceId(id) {
  return typeof id === 'string' &&
    id.length >= 2 &&
    id.length <= 30 &&
    !id.includes('--') &&
    SERVICE_ID_RE.test(id) &&
    !RESERVED_SERVICE_IDS.has(id);
}

function isBlockedRemoteHostname(hostname) {
  const normalized = hostname.toLowerCase().replace(/\.+$/, '');
  if (!normalized) return true;
  if (BLOCKED_REMOTE_HOSTS.has(normalized)) return true;
  return BLOCKED_REMOTE_SUFFIXES.some(suffix => normalized.endsWith(suffix));
}

/**
 * 校验公网受控远程上游目标来源（纯 origin，无凭据，默认拦截私有/回环/元数据地址）。
 */
export function parseControlledRemoteTarget(rawOrigin, { allowPrivateTarget = false } = {}) {
  if (typeof rawOrigin !== 'string' || !rawOrigin) return null;
  const parsed = URL.parse(rawOrigin);
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return null;
  if (parsed.username || parsed.password || parsed.origin !== rawOrigin) return null;
  const unbracketed = parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')
    ? parsed.hostname.slice(1, -1)
    : parsed.hostname;
  if (!unbracketed || unbracketed.includes('%')) return null;
  if (!allowPrivateTarget) {
    if (isIP(unbracketed)) {
      if (isBlockedIp(unbracketed)) return null;
    } else if (isBlockedRemoteHostname(unbracketed)) {
      return null;
    }
  }
  return parsed;
}

/**
 * 远程上游 DNS 防重绑定解析：拒绝任何私有、回环、链路本地或保留 IP 地址。
 */
export function lookupPublicOnly(hostname, options, callback) {
  const opts = typeof options === 'function' ? {} : (options ?? {});
  const cb = typeof options === 'function' ? options : callback;
  lookup(hostname, { ...opts, all: true }, (error, addresses) => {
    if (error) return cb(error);
    const allowed = (addresses ?? []).filter(({ address }) => !isBlockedIp(address));
    if (!allowed.length) return cb(new Error('远程上游主机解析到了受限内网或回环地址'));
    if (opts.all) cb(null, allowed);
    else cb(null, allowed[0].address, allowed[0].family);
  });
}

function normalizeUpstream(serviceId, raw, baseDir) {
  if (!validServiceId(serviceId)) {
    throw new Error(`云端配置包含非法服务名: ${serviceId}`);
  }
  if (!isPlainObject(raw)) {
    throw new Error(`云端配置服务 ${serviceId} 必须是对象`);
  }
  const type = raw.type;
  if (type !== 'remote' && type !== 'static') {
    throw new Error(`云端配置服务 ${serviceId} 的 type 仅支持 remote 或 static`);
  }
  const common = {
    id: serviceId,
    upstreamType: type,
    proxy: true,
    shareCookies: false,
    ...(typeof raw.label === 'string' && raw.label ? { label: raw.label } : {}),
    ...(typeof raw.originAgentCluster === 'boolean' ? { originAgentCluster: raw.originAgentCluster } : {}),
    ...(typeof raw.safeAreaRewrite === 'boolean' ? { safeAreaRewrite: raw.safeAreaRewrite } : {}),
    ...(['query', 'bridge', 'color-scheme'].includes(raw.themeVia) ? { themeVia: raw.themeVia } : {}),
    ...(typeof raw.themeParam === 'string' && raw.themeParam ? { themeParam: raw.themeParam } : {}),
    ...(isPlainObject(raw.container) ? { container: raw.container } : {}),
  };

  if (type === 'static') {
    if (typeof raw.root !== 'string' || !raw.root.trim()) {
      throw new Error(`静态上游服务 ${serviceId} 缺少有效 root 目录`);
    }
    const staticRoot = baseDir ? path.resolve(baseDir, raw.root) : path.resolve(raw.root);
    return {
      ...common,
      origin: `static://${serviceId}`,
      staticRoot,
      spaFallback: raw.spaFallback !== false,
      writePolicy: 'block',
      allowWritePaths: [],
    };
  }

  const allowPrivateTarget = raw.allowPrivateTarget === true;
  const parsed = parseControlledRemoteTarget(raw.target, { allowPrivateTarget });
  if (!parsed) {
    throw new Error(`远程上游服务 ${serviceId} 的 target 无效或命中 SSRF 保护: ${raw.target}`);
  }
  const writePolicy = raw.writePolicy ?? 'block';
  if (!VALID_WRITE_POLICIES.has(writePolicy)) {
    throw new Error(`远程上游服务 ${serviceId} 的 writePolicy 无效: ${writePolicy}`);
  }
  const allowWritePaths = [];
  if (raw.allowWritePaths !== undefined) {
    if (!Array.isArray(raw.allowWritePaths)) {
      throw new Error(`远程上游服务 ${serviceId} 的 allowWritePaths 必须是数组`);
    }
    for (const item of raw.allowWritePaths) {
      if (typeof item !== 'string' || !item.startsWith('/') || /[\s\\#]/.test(item)) {
        throw new Error(`远程上游服务 ${serviceId} 包含非法 allowWritePaths 条目: ${item}`);
      }
      allowWritePaths.push(item);
    }
  }
  const aliases = [];
  if (raw.aliases !== undefined) {
    if (!Array.isArray(raw.aliases)) {
      throw new Error(`远程上游服务 ${serviceId} 的 aliases 必须是数组`);
    }
    for (const alias of raw.aliases) {
      if (!parseControlledRemoteTarget(alias, { allowPrivateTarget })) {
        throw new Error(`远程上游服务 ${serviceId} 的 alias 无效或命中 SSRF 保护: ${alias}`);
      }
      aliases.push(alias);
    }
  }
  return {
    ...common,
    origin: parsed.origin,
    aliases,
    writePolicy,
    allowWritePaths,
    allowPrivateTarget,
  };
}

function normalizeToken(value, label) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`云端配置 ${label} 必须是非空字符串`);
  }
  return value.trim();
}

function normalizePositiveBytes(value, label) {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || value < MIN_MEDIA_BYTES) {
    throw new Error(`云端配置 ${label} 必须是不少于 ${MIN_MEDIA_BYTES} 字节的正整数`);
  }
  return value;
}

/**
 * 校验公网评审模式下的 sessionSecret（fail-fast，严禁回退任何硬编码常量或占位符）。
 */
export function assertValidPublicSessionSecret(secret) {
  if (
    typeof secret !== 'string'
    || secret.trim().length < MIN_SESSION_SECRET_LENGTH
    || PLACEHOLDER_SECRET_RE.test(secret.trim())
    || secret.includes('REPLACE_WITH_')
  ) {
    throw new Error(
      `公网评审模式必须在 MIYOO_CLOUD_CONFIG.sessionSecret（或环境变量 MIYOO_SESSION_SECRET）中提供至少 ${MIN_SESSION_SECRET_LENGTH} 位有效高熵密钥，禁止回退默认值`,
    );
  }
  return secret.trim();
}

function validateCloudConfigObject(raw, baseDir = null) {
  if (!isPlainObject(raw)) throw new Error('MIYOO_CLOUD_CONFIG 根节点必须是 JSON 对象');
  const sessionSecret = raw.sessionSecret !== undefined
    ? normalizeToken(raw.sessionSecret, 'sessionSecret')
    : null;
  const syncToken = raw.syncToken !== undefined
    ? normalizeToken(raw.syncToken, 'syncToken')
    : null;
  const maxMediaBytes = raw.maxMediaBytes !== undefined
    ? normalizePositiveBytes(raw.maxMediaBytes, 'maxMediaBytes')
    : null;
  const projects = new Map();
  if (raw.projects !== undefined) {
    if (!isPlainObject(raw.projects)) throw new Error('MIYOO_CLOUD_CONFIG.projects 必须是对象');
    for (const [slug, entry] of Object.entries(raw.projects)) {
      if (!isValidSlug(slug)) throw new Error(`云端配置包含非法项目 slug: ${slug}`);
      if (!isPlainObject(entry)) throw new Error(`云端配置项目 ${slug} 必须是对象`);
      const viewToken = normalizeToken(entry.viewToken, `projects.${slug}.viewToken`);
      const reviewToken = normalizeToken(entry.reviewToken, `projects.${slug}.reviewToken`);
      const projectSyncToken = entry.syncToken !== undefined
        ? normalizeToken(entry.syncToken, `projects.${slug}.syncToken`)
        : null;
      const effectiveSyncToken = projectSyncToken ?? syncToken;
      if (effectiveSyncToken && (effectiveSyncToken === viewToken || effectiveSyncToken === reviewToken)) {
        throw new Error(`云端配置 projects.${slug}.syncToken 必须独立，不得与 viewToken 或 reviewToken 相同`);
      }
      const projectMaxMediaBytes = entry.maxMediaBytes !== undefined
        ? normalizePositiveBytes(entry.maxMediaBytes, `projects.${slug}.maxMediaBytes`)
        : null;
      const projectDir = typeof entry.projectDir === 'string' && entry.projectDir.trim()
        ? (baseDir ? path.resolve(baseDir, entry.projectDir) : path.resolve(entry.projectDir))
        : null;
      const upstreams = new Map();
      if (entry.upstreams !== undefined) {
        if (!isPlainObject(entry.upstreams)) throw new Error(`云端配置 projects.${slug}.upstreams 必须是对象`);
        for (const [serviceId, svcRaw] of Object.entries(entry.upstreams)) {
          upstreams.set(serviceId, normalizeUpstream(serviceId, svcRaw, baseDir));
        }
      }
      projects.set(slug, {
        slug,
        projectDir,
        viewToken,
        reviewToken,
        syncToken: projectSyncToken,
        maxMediaBytes: projectMaxMediaBytes,
        upstreams,
      });
    }
  }
  return { configured: true, sessionSecret, syncToken, maxMediaBytes, projects };
}

/**
 * 加载受控云端配置（支持选项直接传入对象、文件路径或环境变量 MIYOO_CLOUD_CONFIG）。
 */
export async function loadCloudConfig(options = {}, env = process.env) {
  const envSessionSecret = env.MIYOO_SESSION_SECRET?.trim() || null;
  const envSyncToken = env.MIYOO_SYNC_TOKEN?.trim() || null;
  if (options.cloudConfig && typeof options.cloudConfig === 'object') {
    const cfg = validateCloudConfigObject(options.cloudConfig, null);
    if (!cfg.sessionSecret && envSessionSecret) cfg.sessionSecret = envSessionSecret;
    if (!cfg.syncToken && envSyncToken) cfg.syncToken = envSyncToken;
    return cfg;
  }
  const configPath = typeof options.cloudConfig === 'string' && options.cloudConfig.trim()
    ? options.cloudConfig.trim()
    : (env.MIYOO_CLOUD_CONFIG?.trim() || '');
  if (!configPath) {
    return {
      configured: false,
      sessionSecret: envSessionSecret,
      syncToken: envSyncToken,
      maxMediaBytes: null,
      projects: new Map(),
    };
  }
  const resolvedPath = path.resolve(configPath);
  let parsed;
  try {
    parsed = JSON.parse(await readFile(resolvedPath, 'utf8'));
  } catch (error) {
    throw new Error(`无法读取或解析 MIYOO_CLOUD_CONFIG: ${error.message}`);
  }
  const cfg = validateCloudConfigObject(parsed, path.dirname(resolvedPath));
  if (!cfg.sessionSecret && envSessionSecret) cfg.sessionSecret = envSessionSecret;
  if (!cfg.syncToken && envSyncToken) cfg.syncToken = envSyncToken;
  return cfg;
}

/**
 * 计算项目生效的单文件 MP4 体积上限：公网模式默认 50 MiB 且支持云端配置覆盖，本机模式维持 25 MiB。
 */
export function resolveEffectiveMaxMediaBytes({
  isPublicReview,
  cloudProject = null,
  cloudConfig = null,
  overrideBytes = null,
  localDefaultBytes,
  publicDefaultBytes,
}) {
  if (isPublicReview) {
    return cloudProject?.maxMediaBytes ?? cloudConfig?.maxMediaBytes ?? overrideBytes ?? publicDefaultBytes;
  }
  return overrideBytes ?? localDefaultBytes;
}

/**
 * 为公网评审模式构造受控代理 profile（严格仅包含管理员白名单声明的上游服务）。
 */
export function buildCloudProfile(projectConfig, slug) {
  const services = projectConfig ? [...projectConfig.upstreams.values()] : [];
  return {
    schema: 'miyoo/0',
    id: slug,
    slug,
    services,
  };
}

/**
 * 对 writePolicy 写白名单待匹配路径执行严格解码与防穿越校验；命中任何穿越变形一律返回 null。
 */
export function normalizeWritePolicyPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.startsWith('/')) return null;
  if (/[\x00-\x1f\x7f\\?#]/.test(rawPath) || rawPath.includes('//')) return null;
  if (/%(?:2f|5c|00|2e|25)/i.test(rawPath)) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (!decoded.startsWith('/') || /[\x00-\x1f\x7f\\?#]/.test(decoded) || decoded.includes('//')) return null;
  const segments = decoded.split('/').slice(1);
  for (const segment of segments) {
    if (segment === '.' || segment === '..') return null;
    const beforeSemi = segment.split(';', 1)[0];
    if (beforeSemi === '.' || beforeSemi === '..') return null;
  }
  return decoded;
}

/**
 * 按受控上游 writePolicy 判断写请求是否允许转发至真实上游（须在 mock-engine 短路之后调用）。
 */
export function allowsUpstreamWrite(service, pathname) {
  if (!service?.writePolicy) return true;
  if (service.writePolicy === 'allow-all') return true;
  if (service.writePolicy === 'block') return false;
  if (service.writePolicy === 'allow-auth') {
    const normalized = normalizeWritePolicyPath(pathname);
    if (!normalized) return false;
    const allowed = Array.isArray(service.allowWritePaths) ? service.allowWritePaths : [];
    for (const pattern of allowed) {
      if (typeof pattern !== 'string') continue;
      if (pattern.endsWith('/*')) {
        const prefix = pattern.slice(0, -1);
        if (normalized.startsWith(prefix)) return true;
      } else if (normalized === pattern) {
        return true;
      }
    }
    return false;
  }
  return false;
}
