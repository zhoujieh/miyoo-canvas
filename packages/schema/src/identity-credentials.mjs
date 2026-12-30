// @ts-check
import { createHash, createHmac } from 'node:crypto';
import {
  FORBIDDEN_IDENTITY_HEADERS,
  HTTP_HEADER_NAME_PATTERN,
  IDENTITY_ID_PATTERN,
  UNSAFE_HEADER_CHARS,
} from './security-constants.mjs';

export function isValidIdentityId(/** @type {unknown} */ value) {
  return typeof value === 'string' && IDENTITY_ID_PATTERN.test(value);
}

/**
 * 解析形如 `a=1; b=2` 的 Cookie 字符串为键值对 Map
 */
export function parseCookieString(/** @type {unknown} */ raw) {
  const cookies = new Map();
  if (typeof raw !== 'string' || !raw.trim()) return cookies;
  for (const segment of raw.split(';')) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (!name || UNSAFE_HEADER_CHARS.test(name) || /[=;\s]/.test(name) || UNSAFE_HEADER_CHARS.test(value)) {
      continue;
    }
    cookies.set(name, value);
  }
  return cookies;
}

export function normalizeCredentialCookies(/** @type {unknown} */ rawCookies) {
  if (typeof rawCookies === 'string') return parseCookieString(rawCookies);
  const cookies = new Map();
  if (!rawCookies || typeof rawCookies !== 'object' || Array.isArray(rawCookies)) return cookies;
  for (const [name, value] of Object.entries(rawCookies)) {
    const text = String(value ?? '');
    if (!name || UNSAFE_HEADER_CHARS.test(name) || /[=;\s]/.test(name) || UNSAFE_HEADER_CHARS.test(text)) {
      continue;
    }
    cookies.set(name, text);
  }
  return cookies;
}

/** @returns {Array<[string, string]>} */
export function normalizeCredentialHeaders(/** @type {unknown} */ rawHeaders) {
  /** @type {Array<[string, string]>} */
  const result = [];
  if (!rawHeaders || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) return result;
  for (const [name, value] of Object.entries(rawHeaders)) {
    const lower = name.toLowerCase();
    const text = String(value ?? '');
    if (
      !HTTP_HEADER_NAME_PATTERN.test(name) ||
      FORBIDDEN_IDENTITY_HEADERS.has(lower) ||
      lower.startsWith('proxy-') ||
      UNSAFE_HEADER_CHARS.test(text)
    ) {
      continue;
    }
    result.push([lower, text]);
  }
  return result.sort(([a], [b]) => a.localeCompare(b));
}

export function formatCookieHeader(/** @type {Map<string, string> | null | undefined} */ cookieMap) {
  if (!cookieMap || !cookieMap.size) return null;
  return [...cookieMap.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

/**
 * 计算单份本机身份凭据的摘要（仅用于热更新与缓存失效，绝不泄露明文）
 */
export function credentialConfigHash(/** @type {any} */ cred) {
  if (!cred || typeof cred !== 'object') return null;
  const cookies = [...normalizeCredentialCookies(cred.cookies).entries()].sort(([a], [b]) => a.localeCompare(b));
  const headers = normalizeCredentialHeaders(cred.headers);
  if (!cookies.length && !headers.length) return null;
  return createHash('sha256')
    .update(JSON.stringify({ cookies, headers }))
    .digest('hex')
    .slice(0, 16);
}

/**
 * 合并仓库中的身份元信息与本机/云端凭据状态；严格脱敏，绝不返回 Cookie/Token 明文
 * @param {any[]} [canvasIdentities]
 * @param {Record<string, any>} [profileIdentities]
 * @param {{ publicSafe?: boolean, hmacKey?: string | Buffer | null }} [options]
 */
export function summarizeIdentities(canvasIdentities = [], profileIdentities = {}, options = {}) {
  const { publicSafe = false, hmacKey = null } = options && typeof options === 'object' ? options : {};
  /** @type {Map<string, any>} */
  const byId = new Map();
  /** @type {string[]} */
  const order = [];
  for (const item of Array.isArray(canvasIdentities) ? canvasIdentities : []) {
    if (!item || !isValidIdentityId(item.id) || byId.has(item.id)) continue;
    byId.set(item.id, {
      id: item.id,
      name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : item.id,
      ...(typeof item.description === 'string' && item.description ? { description: item.description } : {}),
      isDefault: item.isDefault === true,
    });
    order.push(item.id);
  }
  if (profileIdentities && typeof profileIdentities === 'object') {
    for (const id of Object.keys(profileIdentities)) {
      if (!isValidIdentityId(id) || byId.has(id)) continue;
      byId.set(id, { id, name: id, isDefault: false });
      order.push(id);
    }
  }
  return order.map(id => {
    const meta = byId.get(id);
    const cred = profileIdentities && Object.hasOwn(profileIdentities, id) ? profileIdentities[id] : null;
    const configHash = credentialConfigHash(cred);
    if (publicSafe) {
      const publicHash = configHash && hmacKey
        ? createHmac('sha256', hmacKey).update(configHash, 'utf8').digest('hex').slice(0, 16)
        : null;
      return {
        id: meta.id,
        name: meta.name,
        isDefault: meta.isDefault,
        configured: Boolean(configHash),
        ...(publicHash ? { configHash: publicHash } : {}),
      };
    }
    const cookies = normalizeCredentialCookies(cred?.cookies);
    const headers = normalizeCredentialHeaders(cred?.headers);
    return {
      ...meta,
      configured: Boolean(configHash),
      cookieNames: [...cookies.keys()].sort(),
      headerNames: headers.map(([k]) => k),
      ...(typeof cred?.updatedAt === 'string' ? { updatedAt: cred.updatedAt } : {}),
      ...(configHash ? { configHash } : {}),
    };
  });
}
