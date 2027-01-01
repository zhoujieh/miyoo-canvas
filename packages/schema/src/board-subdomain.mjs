/**
 * 画板级与单层扁平代理子域标签及来源构造工具（纯 JS，无 Node 依赖，前后端共享）。
 * - 本机多级格式：`b--<boardKey>.<service>.<slug>.miyoo.localhost:<port>`
 *   或带预览：`b--<boardKey>.<previewId>.<service>.<slug>.miyoo.localhost:<port>`
 * - 公网单层扁平格式（仅需 1 张 `*.<baseDomain>` 通配符证书）：
 *   - 服务级：`p--<service>--<slug>.<baseDomain>`
 *   - 画板隔离级：`b--<hash12>.<baseDomain>`
 */

export const BOARD_SUBDOMAIN_PREFIX = 'b--';
export const FLAT_SERVICE_SUBDOMAIN_PREFIX = 'p--';

const BOARD_ID_PATTERN = /^[a-z][a-z0-9_-]{1,63}$/;
const DIRECT_LABEL_PATTERN = /^[a-z][a-z0-9-]{1,59}$/;
const VALID_SUBDOMAIN_LABEL_PATTERN = /^b--[a-z0-9]+(?:-[a-z0-9]+)*(?:--[0-9a-f]{10})?$/;
const FLAT_BOARD_LABEL_PATTERN = /^b--[0-9a-f]{12}$/;
export const SERVICE_ID_PATTERN = /^(?!xn-)[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const BUILTIN_FRAMES_SERVICE_ID = 'miyoo-frames';
export const RESERVED_SERVICE_IDS = Object.freeze(new Set(['canvas', 'www', 'api', 'miyoo']));
export const SYSTEM_RESERVED_SERVICE_IDS = Object.freeze(new Set([BUILTIN_FRAMES_SERVICE_ID]));
export const SLUG_PATTERN = /^(?!xn-)(?!.*--)[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * @param {string} input
 * @param {number} seed
 */
function fnv1a32(input, seed) {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/** @param {string} input */
function stableHash10(input) {
  const hi = fnv1a32(input, 0x811c9dc5).toString(16).padStart(8, '0');
  const lo = fnv1a32('miyoo:' + input, 0x9e3779b1).toString(16).padStart(8, '0');
  return (hi + lo).slice(0, 10);
}

/** @param {string} input */
function stableHash12(input) {
  const hi = fnv1a32('miyoo-flat:' + input, 0x811c9dc5).toString(16).padStart(8, '0');
  const lo = fnv1a32('miyoo-board:' + input, 0x9e3779b1).toString(16).padStart(8, '0');
  return (hi + lo).slice(0, 12);
}

/** @param {unknown} value */
export function isSystemReservedServiceId(value) {
  return typeof value === 'string' && SYSTEM_RESERVED_SERVICE_IDS.has(value);
}

/**
 * 判断服务是否为可面向用户运行/展示的业务服务（过滤 `builtin: true` 与系统保留服务 ID 如 `miyoo-frames`）。
 * @param {unknown} svc
 * @returns {boolean}
 */
export function isUserRunnableService(svc) {
  if (!svc || typeof svc !== 'object') return false;
  const record = /** @type {{ id?: unknown, builtin?: unknown }} */ (svc);
  if (record.builtin === true) return false;
  if (typeof record.id !== 'string' || !record.id.trim()) return false;
  return !isSystemReservedServiceId(record.id);
}

/**
 * 校验服务 ID 是否合法。
 * 默认拒绝系统保留服务 ID（如 `miyoo-frames`，禁止用户 `profile.json` 覆写）；
 * 系统内部挂载内置服务或解析其代理子域时传入 `{ allowSystem: true }`。
 * @param {unknown} value
 * @param {{ allowSystem?: boolean }} [options]
 */
export function validServiceId(value, options = {}) {
  return typeof value === 'string' &&
    value.length >= 2 &&
    value.length <= 30 &&
    !value.includes('--') &&
    SERVICE_ID_PATTERN.test(value) &&
    !RESERVED_SERVICE_IDS.has(value) &&
    (options.allowSystem === true || !SYSTEM_RESERVED_SERVICE_IDS.has(value));
}

/** @param {unknown} value */
export function validFlatSlug(value) {
  return typeof value === 'string' &&
    value.length >= 2 &&
    value.length <= 24 &&
    SLUG_PATTERN.test(value);
}

/**
 * 构造公网单层服务代理子域标签：`p--<service>--<slug>`（长度 <= 59 <= 63，双向可逆）。
 * @param {unknown} serviceId
 * @param {unknown} slug
 */
export function flatServiceSubdomainLabel(serviceId, slug) {
  if (!validServiceId(serviceId, { allowSystem: true }) || !validFlatSlug(slug)) return null;
  const label = `${FLAT_SERVICE_SUBDOMAIN_PREFIX}${serviceId}--${slug}`;
  return label.length <= 63 ? label : null;
}

/**
 * 反向解析 `p--<service>--<slug>` 单层服务子域标签，非法返回 null。
 * @param {unknown} label
 */
export function parseFlatServiceSubdomainLabel(label) {
  if (typeof label !== 'string' || label.length > 63 || !label.startsWith(FLAT_SERVICE_SUBDOMAIN_PREFIX)) {
    return null;
  }
  const rest = label.slice(FLAT_SERVICE_SUBDOMAIN_PREFIX.length);
  const parts = rest.split('--');
  if (parts.length !== 2) return null;
  const [serviceId, slug] = parts;
  if (!validServiceId(serviceId, { allowSystem: true }) || !validFlatSlug(slug)) return null;
  return { serviceId, slug };
}

/**
 * 构造公网单层画板隔离代理子域标签：`b--<hash12>`（15 字符，确定性映射）。
 * @param {unknown} serviceId
 * @param {unknown} slug
 * @param {unknown} boardId
 */
export function flatBoardSubdomainLabel(serviceId, slug, boardId) {
  const serviceLabel = flatServiceSubdomainLabel(serviceId, slug);
  if (!serviceLabel || typeof boardId !== 'string' || !BOARD_ID_PATTERN.test(boardId)) return null;
  return `${BOARD_SUBDOMAIN_PREFIX}${stableHash12(`${serviceLabel}\0${boardId}`)}`;
}

/** @param {unknown} label */
export function isFlatBoardSubdomainLabel(label) {
  return typeof label === 'string' && FLAT_BOARD_LABEL_PATTERN.test(label);
}

/**
 * 将画板 ID 映射为确定、无碰撞且符合 DNS 标签规范的 `b--` 前缀子域标签（<= 63 字符）。
 * - 常规单连字符 ID（无 `_` / `--`，长度 <= 59）直出 `b--<id>`；
 * - 含 `_` / `--` 或超长 ID 输出 `b--<normalizedPrefix>--<hash10>`，与常规分支互不碰撞。
 * @param {unknown} boardId
 */
export function boardSubdomainLabel(boardId) {
  if (typeof boardId !== 'string' || !BOARD_ID_PATTERN.test(boardId)) {
    return null;
  }
  if (DIRECT_LABEL_PATTERN.test(boardId) && !boardId.includes('--') && !boardId.endsWith('-')) {
    return `${BOARD_SUBDOMAIN_PREFIX}${boardId}`;
  }
  const hash = stableHash10(boardId);
  let prefix = boardId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  if (!prefix) prefix = 'board';
  return `${BOARD_SUBDOMAIN_PREFIX}${prefix}--${hash}`;
}

/** @param {unknown} label */
export function isBoardSubdomainLabel(label) {
  return typeof label === 'string' &&
    label.length >= 5 &&
    label.length <= 63 &&
    label.startsWith(BOARD_SUBDOMAIN_PREFIX) &&
    VALID_SUBDOMAIN_LABEL_PATTERN.test(label);
}

/**
 * 基于服务或预览代理 origin 拼接画板级代理 origin。
 * - 若基础代理 origin 为单层扁平服务子域（`p--<service>--<slug>.<baseDomain>`），
 *   则替换为单层画板隔离标签 `b--<hash12>.<baseDomain>`，确保仅需单层通配符证书 `*.<baseDomain>`。
 * - 否则沿用本机多级子域格式 `b--<boardKey>.<baseHost>`。
 * @param {unknown} baseProxyOrigin
 * @param {unknown} boardId
 */
export function buildBoardProxyOrigin(baseProxyOrigin, boardId) {
  if (typeof boardId !== 'string' || !BOARD_ID_PATTERN.test(boardId)) return null;
  if (typeof baseProxyOrigin !== 'string' || !baseProxyOrigin) return null;
  const parsed = URL.parse(baseProxyOrigin);
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return null;
  if (parsed.username || parsed.password || parsed.origin !== baseProxyOrigin) return null;
  const portPart = parsed.port ? `:${parsed.port}` : '';
  const dot = parsed.hostname.indexOf('.');
  if (dot > 0) {
    const firstLabel = parsed.hostname.slice(0, dot);
    const flatService = parseFlatServiceSubdomainLabel(firstLabel);
    if (flatService) {
      const flatLabel = flatBoardSubdomainLabel(flatService.serviceId, flatService.slug, boardId);
      if (!flatLabel) return null;
      const baseDomain = parsed.hostname.slice(dot + 1);
      return `${parsed.protocol}//${flatLabel}.${baseDomain}${portPart}`;
    }
  }
  const label = boardSubdomainLabel(boardId);
  if (!label) return null;
  return `${parsed.protocol}//${label}.${parsed.hostname}${portPart}`;
}

/** @param {any} board */
export function effectiveBoardIdentityId(board) {
  const raw = board?.data?.identity;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

/** @param {any} board */
export function effectiveBoardMockId(board) {
  const raw = board?.data?.mock;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

/**
 * 未配置身份与模拟方案的画板保持既有服务级代理域名，确保零回归。
 * @param {any} board
 */
export function boardNeedsIsolatedSubdomain(board) {
  return Boolean(effectiveBoardIdentityId(board) || effectiveBoardMockId(board));
}
