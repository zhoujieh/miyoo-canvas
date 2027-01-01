// @ts-check
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { read, SCHEMA_VERSION } from '@miyoo/schema';
import { SERVICE_ID_PATTERN } from '@miyoo/schema/board-subdomain';
import { ignoreExpectedError, isExpectedErrorCode } from '@miyoo/schema/errors';
import { CORE_CREDENTIAL_KEY_TOKENS } from '@miyoo/schema/redaction';
import { expectedOrcaAgentId, isPlainObject } from '@miyoo/schema/runtime-primitives';
import { localRequest, readRecentProjects, samePath } from '@miyoo/server/control';
import { deriveBaseSlug, isValidSlug, profileDirFor, projectIdFor, resolveProjectLocation, resolveSafeLocalProfileDir, within } from '@miyoo/server/project-location';
import { logMcpStderr } from '../stderr-log.mjs';

export const MAX_STDIN_LINE_BYTES = 1024 * 1024;
const DEFAULT_CONTAINER_LIMITS = {
  maxDepth: 6,
  maxItems: 32,
  maxProperties: 32,
  maxBytes: 16384,
  maxStringLength: 1024,
};

export const SERVICE_ID_RE2_PATTERN = '^[a-z0-9]+(?:-[a-z0-9]+)*$';
const RUNTIME_PATTERN = Symbol('runtimePattern');

export const agentId = { type: 'string', minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9._:-]{1,64}$' };
export const boardId = { type: 'string', minLength: 2, maxLength: 64, pattern: '^[a-z][a-z0-9_-]{1,63}$' };
export const previewId = {
  type: 'string',
  minLength: 2,
  maxLength: 30,
  pattern: SERVICE_ID_RE2_PATTERN,
  [RUNTIME_PATTERN]: SERVICE_ID_PATTERN,
};
export const serviceId = {
  type: 'string',
  minLength: 2,
  maxLength: 30,
  pattern: SERVICE_ID_RE2_PATTERN,
  [RUNTIME_PATTERN]: SERVICE_ID_PATTERN,
};
export const batchIdSchema = { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9._:-]{1,128}$' };
export const changeItemIdSchema = { type: 'string', minLength: 1, maxLength: 512 };
export const name = { type: 'string', minLength: 1, maxLength: 40 };
export const title = { type: 'string', maxLength: 120 };
export const label = { type: 'string', maxLength: 80 };
export const serviceOriginSchema = { type: 'string', minLength: 1, maxLength: 512 };
export const number = { type: 'number' };
export const boolean = { type: 'boolean' };

/**
 * @param {...string} values
 */
export const enumeration = (...values) => ({ type: 'string', enum: values });

/**
 * @param {string} toolName
 * @param {string} description
 * @param {Record<string, any>} [properties]
 * @param {string[]} [required]
 */
export const tool = (toolName, description, properties = {}, required = []) => ({
  name: toolName,
  description,
  inputSchema: { type: 'object', additionalProperties: false, properties, required },
});

export const object = /** @type {(value: unknown) => value is Record<string, any>} */ (isPlainObject);

const SENSITIVE_KEY_TOKENS = new Set([
  ...CORE_CREDENTIAL_KEY_TOKENS,
  'secrets', 'tokens', 'auth', 'cookies', 'sid',
  'account', 'username',
]);

const SENSITIVE_KEY_PAIRS = new Set([
  'api_key', 'private_key', 'set_cookie', 'session_id',
  'user_name', 'login_id', 'access_key', 'secret_key',
  'client_key', 'auth_key', 'signing_key', 'encryption_key',
]);

const SENSITIVE_KEY_SUBSTRING_RE =
  /(?:password|passwd|passphrase|secret|token|authorization|cookie|apikey|privatekey|credential|bearer|jwt)/;

/**
 * Detect credential-like key names across camelCase, PascalCase, snake_case, kebab-case, and glued lowercase.
 * @param {unknown} key
 * @returns {boolean}
 */
export function isSensitiveKey(key) {
  if (typeof key !== 'string' || !key) return false;
  const tokens = key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    if (SENSITIVE_KEY_TOKENS.has(tokens[i])) return true;
    if (i + 1 < tokens.length && SENSITIVE_KEY_PAIRS.has(`${tokens[i]}_${tokens[i + 1]}`)) return true;
  }
  const compact = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  return SENSITIVE_KEY_SUBSTRING_RE.test(compact);
}

/**
 * @param {unknown} value
 * @param {number} [minLength]
 * @param {number} [maxLength]
 * @returns {boolean}
 */
export function stringFitsLength(value, minLength = 0, maxLength = Infinity) {
  if (typeof value !== 'string') return false;
  if (value.length < minLength) return false;
  if (Number.isFinite(maxLength) && value.length > maxLength * 2) return false;
  let count = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) i++;
    }
    count++;
    if (count > maxLength) return false;
  }
  return count >= minLength;
}

/**
 * @param {unknown} value
 * @param {Record<string, any>} schema
 * @returns {boolean}
 */
function withinContainerLimits(value, schema) {
  const maxDepth = schema.maxDepth ?? DEFAULT_CONTAINER_LIMITS.maxDepth;
  const maxItems = schema.maxItems ?? DEFAULT_CONTAINER_LIMITS.maxItems;
  const maxProperties = schema.maxProperties ?? DEFAULT_CONTAINER_LIMITS.maxProperties;
  const maxBytes = schema.maxBytes ?? DEFAULT_CONTAINER_LIMITS.maxBytes;
  const maxStringLength = schema.maxStringLength ?? DEFAULT_CONTAINER_LIMITS.maxStringLength;

  const state = { approxBytes: 0 };
  /** @param {number} count */
  const addBytes = count => {
    state.approxBytes += count;
    return state.approxBytes <= maxBytes;
  };

  /**
   * @param {unknown} node
   * @param {number} depth
   * @returns {boolean}
   */
  function visit(node, depth) {
    if (node === null || typeof node === 'boolean') return addBytes(5);
    if (typeof node === 'number') return Number.isFinite(node) && addBytes(24);
    if (typeof node === 'string') {
      if (node.length > maxBytes) return false;
      if (!stringFitsLength(node, 0, maxStringLength)) return false;
      return addBytes(node.length + 2);
    }
    if (Array.isArray(node)) {
      if (depth > maxDepth || node.length > maxItems) return false;
      if (!addBytes(2 + Math.max(0, node.length - 1))) return false;
      for (const item of node) {
        if (!visit(item, depth + 1)) return false;
      }
      return true;
    }
    if (object(node)) {
      if (depth > maxDepth) return false;
      const entries = Object.entries(node);
      if (entries.length > maxProperties) return false;
      if (!addBytes(2 + Math.max(0, entries.length - 1))) return false;
      for (const [key, entry] of entries) {
        if (key.length > maxBytes || !stringFitsLength(key, 0, maxStringLength)) return false;
        if (!addBytes(key.length + 3)) return false;
        if (!visit(entry, depth + 1)) return false;
      }
      return true;
    }
    return false;
  }

  if (!visit(value, 1)) return false;
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8') <= maxBytes;
  } catch {
    return false;
  }
}

/**
 * @param {Record<string | symbol, any>} schema
 * @param {unknown} value
 * @param {{ runtimePatternFailed?: boolean }} [ctx]
 * @returns {boolean}
 */
function matches(schema, value, ctx) {
  if (schema.anyOf) return schema.anyOf.some((/** @type {any} */ option) => matches(option, value, ctx));
  if (schema.type === 'null') return value === null;
  if (schema.type === 'boolean') return typeof value === 'boolean';
  if (schema.type === 'array') {
    if (!Array.isArray(value)) return false;
    if (value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? Infinity)) return false;
    if (!withinContainerLimits(value, schema)) return false;
    return !schema.items || value.every(item => matches(schema.items, item, ctx));
  }
  if (schema.type === 'object') {
    if (!object(value)) return false;
    if (schema.required?.some((/** @type {string} */ key) => !Object.hasOwn(value, key))) return false;
    if (!withinContainerLimits(value, schema)) return false;
    return Object.entries(value).every(([key, entry]) =>
      Object.hasOwn(schema.properties ?? {}, key)
        ? matches(schema.properties[key], entry, ctx)
        : schema.additionalProperties !== false);
  }
  if (schema.type === 'number' || schema.type === 'integer') {
    return typeof value === 'number' && Number.isFinite(value) && (schema.type === 'number' || Number.isInteger(value)) &&
      value >= (schema.minimum ?? -Infinity) && value <= (schema.maximum ?? Infinity);
  }
  if (typeof value !== 'string') return false;
  if (!stringFitsLength(value, schema.minLength ?? 0, schema.maxLength ?? Infinity)) return false;
  if (schema.enum && !schema.enum.includes(value)) return false;
  if (schema.pattern && !new RegExp(schema.pattern).test(value)) return false;
  if (schema[RUNTIME_PATTERN] && !schema[RUNTIME_PATTERN].test(value)) {
    if (ctx) ctx.runtimePatternFailed = true;
    return false;
  }
  return true;
}

/**
 * @param {Record<string, any>} schema
 * @param {unknown} args
 */
export function checkArguments(schema, args) {
  if (!object(args) || (schema.required ?? []).some((/** @type {string} */ key) => !Object.hasOwn(args, key))) {
    throw new Error('缺少必填工具参数');
  }
  for (const [key, value] of Object.entries(args)) {
    const ctx = { runtimePatternFailed: false };
    if (!Object.hasOwn(schema.properties, key) || !matches(schema.properties[key], value, ctx)) {
      throw new Error(ctx.runtimePatternFailed ? `工具参数无效：${key}（不能以 xn- 开头）` : '工具参数无效：' + key);
    }
  }
}

/**
 * Resolve safe read/write handles for `canvas/*.json` inside a project root.
 * @param {string} rawProject
 */
export async function projectFiles(rawProject) {
  const location = await resolveProjectLocation(rawProject);
  const projectReal = await realpath(location.root);
  const directory = path.join(projectReal, 'canvas');
  const dirEntry = await ignoreExpectedError(() => lstat(directory), 'ENOENT', null);
  if (dirEntry) {
    if (dirEntry.isSymbolicLink() || !dirEntry.isDirectory()) throw new Error('描述目录必须是项目内的普通目录');
    if (await realpath(directory) !== directory || !within(projectReal, directory)) {
      throw new Error('描述目录必须位于项目内');
    }
  }
  /** @param {string} fileName */
  const fileOf = async fileName => {
    const file = path.join(directory, fileName + '.json');
    const entry = await ignoreExpectedError(() => lstat(file), 'ENOENT', null);
    if (entry && (!entry.isFile() || entry.isSymbolicLink())) throw new Error('描述文件必须是普通文件：' + fileName);
    return file;
  };
  fileOf.location = location;
  fileOf.projectRoot = projectReal;
  return fileOf;
}

/** @param {string} file */
export async function readLayout(file) {
  try { return await read(file); }
  catch (error) {
    if (!isExpectedErrorCode(error, 'ENOENT')) throw error;
    return { data: { schema: SCHEMA_VERSION }, etag: null };
  }
}

/**
 * @param {string} projectRoot
 * @param {string | undefined} profile
 * @param {string | undefined} miyooHomeDir
 * @returns {string}
 */
export function resolveEffectiveProfileDir(projectRoot, profile, miyooHomeDir) {
  const configured = typeof profile === 'string' && profile.trim()
    ? profile.trim()
    : (process.env.MIYOO_PROFILE?.trim() || null);
  return configured ? path.resolve(configured) : profileDirFor(projectIdFor(projectRoot), miyooHomeDir);
}

/**
 * @param {string} projectRoot
 * @param {string | undefined} profile
 * @param {string | undefined} miyooHomeDir
 * @returns {Promise<{ profileDir: string | null, profile: Record<string, any> | undefined }>}
 */
export async function readOptionalProfile(projectRoot, profile, miyooHomeDir) {
  const rawProfileDir = resolveEffectiveProfileDir(projectRoot, profile, miyooHomeDir);
  try {
    const { projectReal, descReal, profileDir, existed } = await resolveSafeLocalProfileDir(projectRoot, rawProfileDir);
    if (!existed) return { profileDir: null, profile: undefined };
    const file = path.join(profileDir, 'profile.json');
    const fileStat = await ignoreExpectedError(() => lstat(file), 'ENOENT', null);
    if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile()) {
      return { profileDir: null, profile: undefined };
    }
    const fileReal = await realpath(file);
    if (within(projectReal, fileReal) || within(descReal, fileReal)) {
      return { profileDir: null, profile: undefined };
    }
    return { profileDir, profile: (await read(file)).data };
  } catch (error) {
    if (!isExpectedErrorCode(error, ['ENOENT', 'ENOTDIR'])) {
      logMcpStderr('读取可选 profile.json 失败', error);
    }
    return { profileDir: null, profile: undefined };
  }
}

/**
 * @template T
 * @param {() => Promise<T>} run
 * @returns {Promise<T>}
 */
export async function retryConflict(run) {
  for (let attempt = 0; ; attempt++) {
    try { return await run(); }
    catch (error) {
      if (!isExpectedErrorCode(error, 'ETAG_CONFLICT') || attempt >= 15) throw error;
      await delay(5 + Math.floor(Math.random() * 15));
    }
  }
}

/** @param {Array<{ level?: string, path?: string, message?: string }>} issues */
export function checkDiagnostics(issues) {
  const errors = issues.filter(item => item.level === 'error');
  if (errors.length) throw new Error(errors.map(item => item.path + ' ' + item.message).join('\n'));
}

/**
 * 查询运行中画布服务 `/api/projects` 并区分已绑定、未绑定与服务不可达/5xx。
 * @param {{ project: string, origin: URL, timeoutMs?: number }} params
 * @returns {Promise<{ status: 'bound', slug: string, httpStatus: 200 } | { status: 'unbound', slug: '', httpStatus: 200 } | { status: 'server_error' | 'unreachable', slug: '', httpStatus: number }>}
 */
export async function resolveBoundSlugWithStatus({ project, origin, timeoutMs = 1500 }) {
  const location = await resolveProjectLocation(project);
  const projectRoot = location.root;
  const projectsRes = await localRequest(origin.href, '/api/projects', { timeoutMs });
  if (!projectsRes) {
    return { status: 'unreachable', slug: '', httpStatus: 0 };
  }
  const httpStatus = typeof projectsRes.status === 'number' ? projectsRes.status : 0;
  if (httpStatus === 200 && Array.isArray(projectsRes.json?.projects)) {
    for (const item of projectsRes.json.projects) {
      if (item?.slug && item?.projectDir && await samePath(item.projectDir, projectRoot)) {
        return { status: 'bound', slug: item.slug, httpStatus: 200 };
      }
    }
    // 服务在线且已返回项目列表，但当前路径未命中：无论列表是否为空均严禁按目录名猜 slug 防同名串改
    return { status: 'unbound', slug: '', httpStatus: 200 };
  }
  if (httpStatus >= 500) {
    return { status: 'server_error', slug: '', httpStatus };
  }
  return { status: 'unreachable', slug: '', httpStatus };
}

/**
 * Resolve the project slug currently bound on the running server or local profile.
 * @param {{ project: string, origin: URL, profile?: string, miyooHomeDir?: string, requireReachable?: boolean }} params
 * @returns {Promise<string>}
 */
export async function resolveBoundSlug({ project, origin, profile, miyooHomeDir, requireReachable = false }) {
  const probed = await resolveBoundSlugWithStatus({ project, origin });
  if (probed.status === 'bound') return probed.slug;
  if (probed.status === 'unbound' || requireReachable) return '';
  const location = await resolveProjectLocation(project);
  const projectRoot = location.root;
  const profileDir = resolveEffectiveProfileDir(projectRoot, profile, miyooHomeDir);
  try {
    const profileData = (await read(path.join(profileDir, 'profile.json'))).data;
    if (isValidSlug(profileData?.slug)) return profileData.slug;
  } catch (error) {
    if (!isExpectedErrorCode(error, ['ENOENT', 'ENOTDIR'])) {
      logMcpStderr('解析绑定 slug 时读取 profile.json 失败', error);
    }
  }
  const recent = await readRecentProjects({ miyooHomeDir });
  for (const item of recent.projects) {
    if (item?.slug && item?.projectDir && await samePath(item.projectDir, projectRoot)) {
      return item.slug;
    }
  }
  return deriveBaseSlug(projectRoot);
}

/** @param {unknown} raw */
function normalizeOrcaSessionId(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) {
    return `orca_session_id:${trimmed}`;
  }
  if (/^orca_session_id:[0-9a-f-]{8,64}$/i.test(trimmed)) {
    return trimmed;
  }
  return null;
}

/**
 * @param {{ agentId?: unknown, sessionId?: unknown }} [params]
 * @returns {{ agentId?: string, sessionId?: string } | null}
 */
export function resolveTrustedCaller({ agentId: callerAgentId, sessionId } = {}) {
  const rawAgentId = callerAgentId === undefined ? process.env.MIYOO_AGENT_ID : callerAgentId;
  const resolvedAgentId = typeof rawAgentId === 'string'
    ? rawAgentId.trim() || null
    : null;
  const rawSession = sessionId === undefined
    ? (process.env.MIYOO_ORCA_SESSION_ID
      ?? process.env.ORCA_AGENT_SESSION_ID
      ?? process.env.ORCA_SESSION_ID
      ?? null)
    : sessionId;
  const resolvedSessionId = normalizeOrcaSessionId(rawSession);
  if (!resolvedAgentId && !resolvedSessionId) return null;
  return {
    ...(resolvedAgentId ? { agentId: resolvedAgentId } : {}),
    ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
  };
}

/**
 * @param {{ agentId?: string, sessionId?: string } | null | undefined} trustedCaller
 * @returns {string | null}
 */
export function resolveRegisteredAgentId(trustedCaller) {
  if (!trustedCaller) return null;
  if (trustedCaller.agentId) return trustedCaller.agentId;
  if (trustedCaller.sessionId) {
    return expectedOrcaAgentId(trustedCaller.sessionId);
  }
  return null;
}
