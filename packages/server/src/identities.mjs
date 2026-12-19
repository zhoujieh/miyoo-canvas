import { createHash } from 'node:crypto';

const IDENTITY_ID_PATTERN = /^[a-z][a-z0-9_-]{1,63}$/;
const HTTP_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const UNSAFE_HEADER_CHARS = /[\r\n\0]/;
const FORBIDDEN_IDENTITY_HEADERS = new Set([
  'host', 'cookie', 'set-cookie', 'content-length', 'transfer-encoding',
  'connection', 'upgrade', 'keep-alive', 'proxy-connection', 'te', 'trailer',
]);

export function isValidIdentityId(value) {
  return typeof value === 'string' && IDENTITY_ID_PATTERN.test(value);
}

/**
 * 解析形如 `a=1; b=2` 的 Cookie 字符串为键值对 Map。
 */
export function parseCookieString(raw) {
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

export function normalizeCredentialCookies(rawCookies) {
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

export function normalizeCredentialHeaders(rawHeaders) {
  const result = [];
  if (!rawHeaders || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) return result;
  for (const [name, value] of Object.entries(rawHeaders)) {
    const lower = name.toLowerCase();
    const text = String(value ?? '');
    if (!HTTP_HEADER_NAME_PATTERN.test(name) || FORBIDDEN_IDENTITY_HEADERS.has(lower) || UNSAFE_HEADER_CHARS.test(text)) {
      continue;
    }
    result.push([lower, text]);
  }
  return result.sort(([a], [b]) => a.localeCompare(b));
}

export function formatCookieHeader(cookieMap) {
  if (!cookieMap || !cookieMap.size) return null;
  return [...cookieMap.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

/**
 * 计算单份本机身份凭据的摘要（仅用于热更新与缓存失效，绝不泄露明文）。
 */
export function credentialConfigHash(cred) {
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
 * 合并仓库中的身份元信息与本机 profile.json 凭据状态；严格脱敏，绝不返回 Cookie/Token 明文。
 */
export function summarizeIdentities(canvasIdentities = [], profileIdentities = {}) {
  const byId = new Map();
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
    const cookies = normalizeCredentialCookies(cred?.cookies);
    const headers = normalizeCredentialHeaders(cred?.headers);
    const configHash = credentialConfigHash(cred);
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

/**
 * 将上游响应的 Set-Cookie 同步到指定身份的隔离 Cookie Jar（支持 Max-Age=0 / Expires 过期删除）。
 */
export function applySetCookieToJar(cookieMap, setCookieHeader) {
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : (setCookieHeader ? [setCookieHeader] : []);
  let changed = false;
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const parts = raw.split(';');
    const first = parts[0]?.trim();
    if (!first) continue;
    const eq = first.indexOf('=');
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    if (!name || UNSAFE_HEADER_CHARS.test(name) || /[=;\s]/.test(name) || UNSAFE_HEADER_CHARS.test(value)) {
      continue;
    }
    let expired = false;
    for (let i = 1; i < parts.length; i++) {
      const attr = parts[i].trim();
      const attrEq = attr.indexOf('=');
      const attrKey = (attrEq >= 0 ? attr.slice(0, attrEq) : attr).trim().toLowerCase();
      const attrVal = attrEq >= 0 ? attr.slice(attrEq + 1).trim() : '';
      if (attrKey === 'max-age') {
        const seconds = Number(attrVal);
        if (Number.isFinite(seconds) && seconds <= 0) expired = true;
      } else if (attrKey === 'expires') {
        const ts = Date.parse(attrVal);
        if (Number.isFinite(ts) && ts <= Date.now()) expired = true;
      }
    }
    if (expired) {
      if (cookieMap.delete(name)) changed = true;
    } else if (cookieMap.get(name) !== value) {
      cookieMap.set(name, value);
      changed = true;
    }
  }
  return changed;
}

/**
 * 项目级场景身份运行时 Cookie Jar：按 identityId 严格隔离，避免同屏多画板串号。
 */
export function createIdentityStore() {
  const jars = new Map();

  function ensureJar(identityId, profileIdentities) {
    const cred = profileIdentities && Object.hasOwn(profileIdentities, identityId)
      ? profileIdentities[identityId]
      : null;
    const configHash = credentialConfigHash(cred);
    let entry = jars.get(identityId);
    if (!entry || entry.configHash !== configHash) {
      entry = {
        configHash,
        cookies: normalizeCredentialCookies(cred?.cookies),
      };
      jars.set(identityId, entry);
    }
    return { entry, cred };
  }

  return {
    prepareUpstream(identityId, profileIdentities) {
      if (!identityId || !isValidIdentityId(identityId)) return null;
      const { entry, cred } = ensureJar(identityId, profileIdentities);
      return {
        identityId,
        cookieHeader: formatCookieHeader(entry.cookies),
        headers: normalizeCredentialHeaders(cred?.headers),
      };
    },
    recordSetCookies(identityId, setCookieHeaders, profileIdentities) {
      if (!identityId || !isValidIdentityId(identityId)) return false;
      const { entry } = ensureJar(identityId, profileIdentities);
      return applySetCookieToJar(entry.cookies, setCookieHeaders);
    },
    clear(identityId) {
      if (identityId) jars.delete(identityId);
      else jars.clear();
    },
    snapshotCookieNames(identityId) {
      const entry = jars.get(identityId);
      return entry ? [...entry.cookies.keys()].sort() : [];
    },
  };
}
