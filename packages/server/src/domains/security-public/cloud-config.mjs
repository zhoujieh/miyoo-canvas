// @ts-check
import { lstat, readFile } from 'node:fs/promises';
import { lookup } from 'node:dns';
import { isIP } from 'node:net';
import path from 'node:path';
import { isPlainObject } from '../kernel/runtime-utils.mjs';
import { RESERVED_SERVICE_IDS, SERVICE_ID_PATTERN, SYSTEM_RESERVED_SERVICE_IDS } from '@miyoo/schema/board-subdomain';
import { mergeBuiltinFramesServices } from '../surfaces/frames/frame-static-service.mjs';
import {
  FORBIDDEN_IDENTITY_HEADERS as FORBIDDEN_UPSTREAM_HEADERS,
  HTTP_HEADER_NAME_PATTERN as HTTP_HEADER_NAME_RE,
  UNSAFE_HEADER_CHARS,
} from '@miyoo/schema/security-constants';
import { isValidLoggedInCookieName, isValidServiceLoginPath } from '@miyoo/schema/service-login';
import { isValidIdentityId } from './identities.mjs';
import { isValidSlug } from '../kernel/project-location.mjs';
import { isBlockedIp } from '../proxy-snapshot/snapshot-image.mjs';

const SERVICE_ID_RE = SERVICE_ID_PATTERN;
const VALID_WRITE_POLICIES = new Set(['block', 'allow-auth', 'allow-all']);
const VALID_CREDENTIAL_MODES = new Set(['none', 'scenario-only', 'visitor-login']);
const VALID_VIEWER_WRITE_POLICIES = new Set(['inherit', 'block', 'allow-auth']);
const PLACEHOLDER_SECRET_RE = /^<[^>]+>$/;
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const INTERNAL_MIYOO_COOKIE_RE = /^(?:__(?:host|secure)-)?miyoo_/i;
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

/** @param {unknown} id */
function validServiceId(id) {
  return typeof id === 'string' && id.length >= 2 && id.length <= 30 && !id.includes('--') &&
    SERVICE_ID_RE.test(id) && !RESERVED_SERVICE_IDS.has(id) && !SYSTEM_RESERVED_SERVICE_IDS.has(id);
}

/** @param {string} hostname */
function isBlockedRemoteHostname(hostname) {
  const normalized = hostname.toLowerCase().replace(/\.+$/, '');
  if (!normalized) return true;
  if (BLOCKED_REMOTE_HOSTS.has(normalized)) return true;
  return BLOCKED_REMOTE_SUFFIXES.some(suffix => normalized.endsWith(suffix));
}

/**
 * 校验公网受控远程上游目标来源（纯 origin，无凭据，默认拦截私有/回环/元数据地址）。
 */
/** @param {unknown} rawOrigin @param {{ allowPrivateTarget?: boolean }} [options] */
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
/** @param {string} hostname @param {any} options @param {any} [callback] */
export function lookupPublicOnly(hostname, options, callback) {
  const opts = typeof options === 'function' ? {} : (options ?? {});
  const cb = typeof options === 'function' ? options : callback;
  lookup(hostname, { ...opts, all: true }, (error, addresses) => {
    if (error) return cb(error);
    const allowed = (Array.isArray(addresses) ? addresses : []).filter((/** @type {any} */ { address }) => !isBlockedIp(address));
    if (!allowed.length) return cb(new Error('远程上游主机解析到了受限内网或回环地址'));
    if (opts.all) cb(null, allowed);
    else cb(null, allowed[0].address, allowed[0].family);
  });
}

/** @param {any} value @param {string} label @param {Record<string, string | undefined> | undefined} env @returns {string} */
function resolveEnvString(value, label, env) {
  if (typeof value !== 'string') return value;
  if (!value.startsWith('$ENV:')) return value;
  const varName = value.slice(5);
  if (!ENV_VAR_NAME_RE.test(varName)) {
    throw new Error(`云端配置 ${label} 的环境变量引用格式无效`);
  }
  const resolved = env?.[varName];
  if (typeof resolved !== 'string' || resolved.length === 0 || !resolved.trim()) {
    throw new Error(`云端配置 ${label} 引用的环境变量 ${varName} 未定义或为空`);
  }
  return resolved;
}

/**
 * 以 G1 启动硬门禁读取机密 JSON 文件：禁止软链、必须为普通文件，且 POSIX 权限须为 0600/0400。
 */
/** @param {string} resolvedPath @param {string} [label] @returns {Promise<any>} */
export async function readSecureJsonFile(resolvedPath, label = 'MIYOO_CLOUD_CONFIG') {
  let info;
  try {
    info = await lstat(resolvedPath);
  } catch (error) {
    throw new Error(`无法访问 ${label}: ${/** @type {Error} */ (error)?.message ?? error}`);
  }
  if (info.isSymbolicLink()) {
    throw new Error(`禁止通过符号链接加载 ${label}: ${resolvedPath}`);
  }
  if (!info.isFile()) {
    throw new Error(`${label} 必须是普通文件: ${resolvedPath}`);
  }
  if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) {
    const octal = (info.mode & 0o777).toString(8).padStart(4, '0');
    throw new Error(`${label} 文件权限过宽（当前 ${octal}，仅允许 0600 或 0400）: ${resolvedPath}`);
  }
  try {
    return JSON.parse(await readFile(resolvedPath, 'utf8'));
  } catch (error) {
    throw new Error(`无法读取或解析 ${label}: ${/** @type {Error} */ (error)?.message ?? error}`);
  }
}

/** @param {any} rawHeaders @param {string} label @param {Record<string, string | undefined> | undefined} env @returns {Array<[string, string]>} */
function normalizeCheckedHeaders(rawHeaders, label, env) {
  if (!isPlainObject(rawHeaders)) {
    throw new Error(`云端配置 ${label} 必须是对象`);
  }
  /** @type {Array<[string, string]>} */
  const pairs = [];
  for (const [name, rawVal] of Object.entries(rawHeaders)) {
    if (typeof rawVal !== 'string') {
      throw new Error(`云端配置 ${label}.${name} 必须是字符串`);
    }
    const resolved = resolveEnvString(rawVal, `${label}.${name}`, env);
    const lower = name.toLowerCase();
    if (
      !HTTP_HEADER_NAME_RE.test(name)
      || FORBIDDEN_UPSTREAM_HEADERS.has(lower)
      || lower.startsWith('proxy-')
      || UNSAFE_HEADER_CHARS.test(resolved)
    ) {
      throw new Error(`云端配置 ${label} 包含不允许或非法的请求头: ${name}`);
    }
    pairs.push([lower, resolved]);
  }
  return pairs.sort(([a], [b]) => a.localeCompare(b));
}

/** @param {any} rawCookies @param {string} label @param {Record<string, string | undefined> | undefined} env @returns {Record<string, string>} */
function normalizeCheckedCookies(rawCookies, label, env) {
  /** @type {Record<string, string>} */
  const cookies = {};
  if (typeof rawCookies === 'string') {
    const resolved = resolveEnvString(rawCookies, label, env);
    if (UNSAFE_HEADER_CHARS.test(resolved)) {
      throw new Error(`云端配置 ${label} Cookie 凭据包含非法换行或空字节`);
    }
    for (const segment of resolved.split(';')) {
      const trimmed = segment.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) {
        throw new Error(`云端配置 ${label} 包含格式无效的 Cookie 条目`);
      }
      const name = trimmed.slice(0, eq).trim();
      const value = trimmed.slice(eq + 1).trim();
      if (!name || UNSAFE_HEADER_CHARS.test(name) || /[=;\s]/.test(name) || UNSAFE_HEADER_CHARS.test(value)) {
        throw new Error(`云端配置 ${label} 包含非法 Cookie 名称或取值`);
      }
      if (INTERNAL_MIYOO_COOKIE_RE.test(name)) {
        throw new Error(`云端配置 ${label} 禁止声明内部保留 Cookie: ${name}`);
      }
      cookies[name] = value;
    }
    return cookies;
  }
  if (!isPlainObject(rawCookies)) {
    throw new Error(`云端配置 ${label} 必须是字符串或键值对对象`);
  }
  for (const [name, rawVal] of Object.entries(rawCookies)) {
    if (typeof rawVal !== 'string') {
      throw new Error(`云端配置 ${label}.${name} 必须是字符串`);
    }
    const resolved = resolveEnvString(rawVal, `${label}.${name}`, env);
    if (!name || UNSAFE_HEADER_CHARS.test(name) || /[=;\s]/.test(name) || UNSAFE_HEADER_CHARS.test(resolved)) {
      throw new Error(`云端配置 ${label} 包含非法 Cookie 名称或取值: ${name}`);
    }
    if (INTERNAL_MIYOO_COOKIE_RE.test(name)) {
      throw new Error(`云端配置 ${label} 禁止声明内部保留 Cookie: ${name}`);
    }
    cookies[name] = resolved;
  }
  return cookies;
}

/** @param {any} rawIdentities @param {string} label @param {Record<string, string | undefined> | undefined} env @returns {Record<string, { cookies: Record<string, string>, headers: Record<string, string> }>} */
function normalizeIdentitiesMap(rawIdentities, label, env) {
  if (!isPlainObject(rawIdentities)) {
    throw new Error(`云端配置 ${label} 必须是对象`);
  }
  /** @type {Record<string, { cookies: Record<string, string>, headers: Record<string, string> }>} */
  const result = {};
  for (const [identityId, rawCred] of Object.entries(rawIdentities)) {
    if (!isValidIdentityId(identityId)) {
      throw new Error(`云端配置 ${label} 包含非法身份 ID: ${identityId}`);
    }
    if (!isPlainObject(rawCred)) {
      throw new Error(`云端配置 ${label}.${identityId} 必须是对象`);
    }
    const cookies = rawCred.cookies !== undefined && rawCred.cookies !== null
      ? normalizeCheckedCookies(rawCred.cookies, `${label}.${identityId}.cookies`, env)
      : {};
    const headerPairs = rawCred.headers !== undefined && rawCred.headers !== null
      ? normalizeCheckedHeaders(rawCred.headers, `${label}.${identityId}.headers`, env)
      : [];
    result[identityId] = {
      cookies,
      headers: Object.fromEntries(headerPairs),
    };
  }
  return result;
}

/** @param {string} serviceId @param {any} raw @param {string | null} baseDir @param {Record<string, string | undefined> | undefined} env */
function normalizeUpstream(serviceId, raw, baseDir, env) {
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
  if (raw.loginPath !== undefined && raw.loginPath !== null && !isValidServiceLoginPath(raw.loginPath)) {
    throw new Error(`云端配置服务 ${serviceId} 的 loginPath 必须是合法站内相对路径`);
  }
  if (raw.loggedInCookie !== undefined && raw.loggedInCookie !== null && !isValidLoggedInCookieName(raw.loggedInCookie)) {
    throw new Error(`云端配置服务 ${serviceId} 的 loggedInCookie 无效或使用了保留前缀`);
  }
  const loginFields = (typeof raw.loginPath === 'string' && raw.loginPath)
    ? {
      loginPath: raw.loginPath,
      ...(typeof raw.loggedInCookie === 'string' && raw.loggedInCookie ? { loggedInCookie: raw.loggedInCookie } : {}),
    }
    : {};
  const common = {
    id: serviceId,
    upstreamType: type,
    proxy: true,
    shareCookies: false,
    ...(typeof raw.label === 'string' && raw.label ? { label: raw.label } : {}),
    ...(typeof raw.originAgentCluster === 'boolean' ? { originAgentCluster: raw.originAgentCluster } : {}),
    ...(typeof raw.safeAreaRewrite === 'boolean' ? { safeAreaRewrite: raw.safeAreaRewrite } : {}),
    ...(['auto', 'inset', 'cover'].includes(raw.safeAreaMode) ? { safeAreaMode: raw.safeAreaMode } : {}),
    ...(['query', 'bridge', 'color-scheme'].includes(raw.themeVia) ? { themeVia: raw.themeVia } : {}),
    ...(typeof raw.themeParam === 'string' && raw.themeParam ? { themeParam: raw.themeParam } : {}),
    ...(isPlainObject(raw.container) ? { container: raw.container } : {}),
  };

  if (type === 'static') {
    if (typeof raw.root !== 'string' || !raw.root.trim()) {
      throw new Error(`静态上游服务 ${serviceId} 缺少有效 root 目录`);
    }
    if (raw.credentialMode !== undefined && raw.credentialMode !== 'none') {
      throw new Error(`静态上游服务 ${serviceId} 的 credentialMode 仅允许 none`);
    }
    const staticRoot = baseDir ? path.resolve(baseDir, raw.root) : path.resolve(raw.root);
    return {
      ...common,
      origin: `static://${serviceId}`,
      staticRoot,
      spaFallback: raw.spaFallback !== false,
      writePolicy: 'block',
      allowWritePaths: [],
      credentialMode: 'none',
      defaultIdentity: null,
      viewerWritePolicy: 'inherit',
      denyWritePaths: [],
      exposeCookieNames: [],
      upstreamHeaders: [],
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
  /** @type {string[]} */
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
  let defaultIdentity = null;
  if (raw.defaultIdentity !== undefined && raw.defaultIdentity !== null) {
    if (!isValidIdentityId(raw.defaultIdentity)) {
      throw new Error(`远程上游服务 ${serviceId} 的 defaultIdentity 无效: ${raw.defaultIdentity}`);
    }
    defaultIdentity = raw.defaultIdentity;
  }
  if (raw.credentialMode !== undefined && !VALID_CREDENTIAL_MODES.has(raw.credentialMode)) {
    throw new Error(`远程上游服务 ${serviceId} 的 credentialMode 无效: ${raw.credentialMode}`);
  }
  if (defaultIdentity && raw.credentialMode === 'visitor-login') {
    throw new Error(`远程上游服务 ${serviceId} 不能同时配置 defaultIdentity 与 credentialMode=visitor-login`);
  }
  const credentialMode = raw.credentialMode ?? (defaultIdentity ? 'scenario-only' : 'none');
  const viewerWritePolicy = raw.viewerWritePolicy ?? 'inherit';
  if (!VALID_VIEWER_WRITE_POLICIES.has(viewerWritePolicy)) {
    throw new Error(`远程上游服务 ${serviceId} 的 viewerWritePolicy 无效: ${viewerWritePolicy}`);
  }
  /** @type {string[]} */
  const denyWritePaths = [];
  if (raw.denyWritePaths !== undefined) {
    if (!Array.isArray(raw.denyWritePaths)) {
      throw new Error(`远程上游服务 ${serviceId} 的 denyWritePaths 必须是数组`);
    }
    for (const item of raw.denyWritePaths) {
      if (
        typeof item !== 'string'
        || !item
        || item.length > 200
        || (!item.startsWith('/') && !item.startsWith('*/'))
        || /[\x00-\x1f\x7f\s\\#]/.test(item)
      ) {
        throw new Error(`远程上游服务 ${serviceId} 包含非法 denyWritePaths 条目: ${item}`);
      }
      denyWritePaths.push(item);
    }
  }
  /** @type {string[]} */
  const exposeCookieNames = [];
  if (raw.exposeCookieNames !== undefined) {
    if (!Array.isArray(raw.exposeCookieNames)) {
      throw new Error(`远程上游服务 ${serviceId} 的 exposeCookieNames 必须是数组`);
    }
    for (const item of raw.exposeCookieNames) {
      if (
        typeof item !== 'string'
        || !item
        || UNSAFE_HEADER_CHARS.test(item)
        || /[=;\s]/.test(item)
        || INTERNAL_MIYOO_COOKIE_RE.test(item)
      ) {
        throw new Error(`远程上游服务 ${serviceId} 包含非法 exposeCookieNames 条目: ${item}`);
      }
      exposeCookieNames.push(item);
    }
  }
  const upstreamHeaders = raw.headers !== undefined && raw.headers !== null
    ? normalizeCheckedHeaders(raw.headers, `upstreams.${serviceId}.headers`, env)
    : [];
  /** @type {string[]} */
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
    credentialMode,
    defaultIdentity,
    viewerWritePolicy,
    denyWritePaths,
    exposeCookieNames,
    upstreamHeaders,
    ...(!defaultIdentity && credentialMode !== 'scenario-only' ? loginFields : {}),
  };
}

/** @param {unknown} value @param {string} label @param {Record<string, string | undefined> | undefined} env */
function normalizeToken(value, label, env) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new Error(`云端配置 ${label} 必须是非空字符串`);
  }
  const resolved = resolveEnvString(value, label, env);
  if (!resolved.trim()) {
    throw new Error(`云端配置 ${label} 必须是非空字符串`);
  }
  return resolved.trim();
}

/** @param {unknown} value @param {string} label @returns {number | null} */
function normalizePositiveBytes(value, label) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < MIN_MEDIA_BYTES) {
    throw new Error(`云端配置 ${label} 必须是不少于 ${MIN_MEDIA_BYTES} 字节的正整数`);
  }
  return value;
}

/** @param {unknown} value @returns {boolean} */
function isInvalidSecretValue(value) {
  return (
    typeof value !== 'string'
    || value.trim().length < MIN_SESSION_SECRET_LENGTH
    || PLACEHOLDER_SECRET_RE.test(value.trim())
    || value.includes('REPLACE_WITH_')
  );
}

/**
 * 校验公网评审模式下的 sessionSecret（fail-fast，严禁回退任何硬编码常量或占位符）。
 */
/** @param {unknown} secret */
export function assertValidPublicSessionSecret(secret) {
  if (isInvalidSecretValue(secret)) {
    throw new Error(
      `公网评审模式必须在 MIYOO_CLOUD_CONFIG.sessionSecret（或环境变量 MIYOO_SESSION_SECRET）中提供至少 ${MIN_SESSION_SECRET_LENGTH} 位有效高熵密钥，禁止回退默认值`,
    );
  }
  return /** @type {string} */ (secret).trim();
}

/**
 * 校验公网评审台管理员口令 adminToken（fail-fast，拒绝占位符与过短弱口令）。
 */
/** @param {unknown} token */
export function assertValidPublicAdminToken(token) {
  if (isInvalidSecretValue(token)) {
    throw new Error(
      `公网评审台管理员口令 adminToken（或环境变量 MIYOO_PUBLIC_ADMIN_TOKEN）长度须不少于 ${MIN_SESSION_SECRET_LENGTH} 位，且禁止使用占位符`,
    );
  }
  return /** @type {string} */ (token).trim();
}

/** @param {unknown} rawFilePath @param {string | null} baseDir @param {string} label @param {Record<string, string | undefined> | undefined} env */
async function loadExternalCredentialsFile(rawFilePath, baseDir, label, env) {
  if (typeof rawFilePath !== 'string' || !rawFilePath.trim()) {
    throw new Error(`云端配置 ${label} 必须是非空文件路径字符串`);
  }
  const resolved = baseDir ? path.resolve(baseDir, rawFilePath.trim()) : path.resolve(rawFilePath.trim());
  const parsed = await readSecureJsonFile(resolved, label);
  if (!isPlainObject(parsed)) {
    throw new Error(`${label} 根节点必须是 JSON 对象`);
  }
  return { parsed, env };
}

/** @param {any} raw @param {string | null} [baseDir] @param {Record<string, string | undefined>} [env] @returns {Promise<{ configured: boolean, sessionSecret: string | null, syncToken: string | null, adminToken: string | null, maxMediaBytes: number | null, trustProxy: boolean, projects: Map<string, any>, configPath: string | null }>} */
async function validateCloudConfigObject(raw, baseDir = null, env = process.env) {
  if (!isPlainObject(raw)) throw new Error('MIYOO_CLOUD_CONFIG 根节点必须是 JSON 对象');
  const sessionSecret = raw.sessionSecret !== undefined ? normalizeToken(raw.sessionSecret, 'sessionSecret', env) : null;
  const syncToken = raw.syncToken !== undefined ? normalizeToken(raw.syncToken, 'syncToken', env) : null;
  const adminToken = raw.adminToken !== undefined ? normalizeToken(raw.adminToken, 'adminToken', env) : null;
  const maxMediaBytes = raw.maxMediaBytes !== undefined ? normalizePositiveBytes(raw.maxMediaBytes, 'maxMediaBytes') : null;
  if (raw.trustProxy !== undefined && typeof raw.trustProxy !== 'boolean') throw new Error('云端配置 trustProxy 必须是布尔值');
  const trustProxy = raw.trustProxy !== false;

  /** @type {Record<string, any> | null} */
  let topLevelCredentialsByProject = null;
  if (raw.credentialsFile !== undefined && raw.credentialsFile !== null) {
    const { parsed } = await loadExternalCredentialsFile(raw.credentialsFile, baseDir, 'credentialsFile', env);
    if (parsed.projects !== undefined) {
      if (!isPlainObject(parsed.projects)) {
        throw new Error('credentialsFile.projects 必须是对象');
      }
      topLevelCredentialsByProject = parsed.projects;
    } else if (parsed.identities !== undefined) {
      topLevelCredentialsByProject = { '*': { identities: parsed.identities } };
    } else {
      topLevelCredentialsByProject = { '*': { identities: parsed } };
    }
  }

  /** @type {Map<string, any>} */
  const projects = new Map();
  if (raw.projects !== undefined) {
    if (!isPlainObject(raw.projects)) throw new Error('MIYOO_CLOUD_CONFIG.projects 必须是对象');
    for (const [slug, entry] of Object.entries(raw.projects)) {
      if (!isValidSlug(slug)) throw new Error(`云端配置包含非法项目 slug: ${slug}`);
      if (!isPlainObject(entry)) throw new Error(`云端配置项目 ${slug} 必须是对象`);
      const viewToken = normalizeToken(entry.viewToken, `projects.${slug}.viewToken`, env);
      const reviewToken = normalizeToken(entry.reviewToken, `projects.${slug}.reviewToken`, env);
      const projectSyncToken = entry.syncToken !== undefined
        ? normalizeToken(entry.syncToken, `projects.${slug}.syncToken`, env)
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

      /** @type {Record<string, any>} */
      let identities = {};
      if (topLevelCredentialsByProject) {
        const sharedEntry = topLevelCredentialsByProject['*'];
        if (isPlainObject(sharedEntry?.identities)) {
          Object.assign(identities, normalizeIdentitiesMap(sharedEntry.identities, `credentialsFile.identities`, env));
        }
        const projCred = topLevelCredentialsByProject[slug];
        if (projCred !== undefined) {
          if (!isPlainObject(projCred)) {
            throw new Error(`credentialsFile.projects.${slug} 必须是对象`);
          }
          const rawMap = Object.hasOwn(projCred, 'identities') ? projCred.identities : projCred;
          Object.assign(identities, normalizeIdentitiesMap(rawMap, `credentialsFile.projects.${slug}.identities`, env));
        }
      }
      if (entry.credentialsFile !== undefined && entry.credentialsFile !== null) {
        const { parsed } = await loadExternalCredentialsFile(
          entry.credentialsFile,
          baseDir,
          `projects.${slug}.credentialsFile`,
          env,
        );
        const rawMap = Object.hasOwn(parsed, 'identities') ? parsed.identities : parsed;
        Object.assign(identities, normalizeIdentitiesMap(rawMap, `projects.${slug}.credentialsFile`, env));
      }
      if (entry.identities !== undefined && entry.identities !== null) {
        Object.assign(identities, normalizeIdentitiesMap(entry.identities, `projects.${slug}.identities`, env));
      }

      /** @type {Map<string, any>} */
      const upstreams = new Map();
      if (entry.upstreams !== undefined) {
        if (!isPlainObject(entry.upstreams)) throw new Error(`云端配置 projects.${slug}.upstreams 必须是对象`);
        for (const [serviceId, svcRaw] of Object.entries(entry.upstreams)) {
          upstreams.set(serviceId, normalizeUpstream(serviceId, svcRaw, baseDir, env));
        }
      }
      projects.set(slug, {
        slug,
        projectDir,
        viewToken,
        reviewToken,
        syncToken: projectSyncToken,
        maxMediaBytes: projectMaxMediaBytes,
        identities,
        upstreams,
      });
    }
  }
  return { configured: true, sessionSecret, syncToken, adminToken, maxMediaBytes, trustProxy, projects, configPath: null };
}

/**
 * 加载受控云端配置（支持选项直接传入对象、文件路径或环境变量 MIYOO_CLOUD_CONFIG）。
 */
/** @param {{ cloudConfig?: any }} [options] @param {Record<string, string | undefined>} [env] */
export async function loadCloudConfig(options = {}, env = process.env) {
  const envSessionSecret = env.MIYOO_SESSION_SECRET?.trim() || null;
  const envSyncToken = env.MIYOO_SYNC_TOKEN?.trim() || null;
  const envAdminToken = env.MIYOO_PUBLIC_ADMIN_TOKEN?.trim() || null;
  if (options.cloudConfig && typeof options.cloudConfig === 'object') {
    const cfg = await validateCloudConfigObject(options.cloudConfig, null, env);
    if (!cfg.sessionSecret && envSessionSecret) cfg.sessionSecret = envSessionSecret;
    if (!cfg.syncToken && envSyncToken) cfg.syncToken = envSyncToken;
    if (!cfg.adminToken && envAdminToken) cfg.adminToken = envAdminToken;
    if (cfg.adminToken !== null) cfg.adminToken = assertValidPublicAdminToken(cfg.adminToken);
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
      adminToken: envAdminToken !== null ? assertValidPublicAdminToken(envAdminToken) : null,
      maxMediaBytes: null,
      trustProxy: true,
      projects: new Map(),
      configPath: null,
    };
  }
  const resolvedPath = path.resolve(configPath);
  const parsed = await readSecureJsonFile(resolvedPath, 'MIYOO_CLOUD_CONFIG');
  const cfg = await validateCloudConfigObject(parsed, path.dirname(resolvedPath), env);
  cfg.configPath = resolvedPath;
  if (!cfg.sessionSecret && envSessionSecret) cfg.sessionSecret = envSessionSecret;
  if (!cfg.syncToken && envSyncToken) cfg.syncToken = envSyncToken;
  if (!cfg.adminToken && envAdminToken) cfg.adminToken = envAdminToken;
  if (cfg.adminToken !== null) cfg.adminToken = assertValidPublicAdminToken(cfg.adminToken);
  return cfg;
}

/**
 * 计算项目生效的单文件 MP4 体积上限：公网模式默认 50 MiB 且支持云端配置覆盖，本机模式维持 25 MiB。
 */
/** @param {{ isPublicReview: boolean, cloudProject?: any, cloudConfig?: any, overrideBytes?: number | null, localDefaultBytes: number, publicDefaultBytes: number }} params */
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
 * 为公网评审模式构造受控代理 profile（严格仅包含管理员白名单声明的上游服务、内置只读 Frame 静态服务与云端场景凭据）。
 */
/** @param {any} projectConfig @param {string} slug @param {string | null} [descDir] */
export function buildCloudProfile(projectConfig, slug, descDir = null) {
  const services = mergeBuiltinFramesServices(projectConfig ? [...projectConfig.upstreams.values()] : [], descDir);
  const identities = projectConfig?.identities && typeof projectConfig.identities === 'object'
    ? projectConfig.identities
    : {};
  return {
    schema: 'miyoo/0',
    id: slug,
    slug,
    services,
    identities,
  };
}

/**
 * 对 writePolicy 写白名单待匹配路径执行严格解码与防穿越校验；命中任何穿越变形一律返回 null。
 */
/** @param {unknown} rawPath */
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
/** @param {any} service @param {string} pathname */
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
