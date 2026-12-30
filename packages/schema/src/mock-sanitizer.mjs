// @ts-check
import { isBasicAuthBase64 } from './validate.mjs';
import { CORE_SENSITIVE_KEY_EXACT } from './redaction.mjs';

/**
 * 脱敏录制清洗器：录制真实接口返回为模拟底稿时，自动剥离/脱敏敏感头与敏感字段，防止凭据入仓
 */

export const REDACTED_PLACEHOLDER = '[REDACTED]';

const HOP_BY_HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
  'content-length', 'content-encoding', 'etag', 'last-modified', 'date',
]);

const SENSITIVE_HEADER_NAMES = new Set([
  'cookie', 'set-cookie', 'authorization', 'proxy-authorization',
  'proxy-authenticate', 'www-authenticate', 'x-api-key', 'api-key',
  'x-auth-token', 'x-access-token', 'x-refresh-token', 'x-csrf-token',
  'x-xsrf-token', 'x-session', 'x-session-id', 'x-session-key',
  'x-session-token', 'x-sid', 'x-secret', 'x-signature',
  'token', 'access-token', 'refresh-token',
  'session', 'session-key', 'jsessionid', 'phpsessid', 'connect.sid', 'sid',
]);

const SENSITIVE_HEADER_PATTERN = /(?:cookie|auth|token|secret|password|passwd|pwd|credential|session|sessid|sesskey|jsessionid|phpsessid|connect\.?sid|(?:^|[-_.])sid(?:$|[-_.])|api[-_]?key|private[-_]?key|signature|jwt)/i;

const SENSITIVE_KEY_EXACT = new Set(CORE_SENSITIVE_KEY_EXACT);

const SENSITIVE_KEY_PATTERN = /(?:password|passwd|passphrase|pwd|token|secret|apikey|accesskey|secretkey|privatekey|signingkey|encryptionkey|authorization|cookie|credential|sessionid|sessionkey|sessid|sesskey|jsessionid|phpsessid|connectsid|^session$|^jwt$|^sid$)/i;

/** @param {unknown} name */
export function isSensitiveHeaderName(name) {
  if (typeof name !== 'string' || !name) return false;
  const lower = name.toLowerCase();
  return SENSITIVE_HEADER_NAMES.has(lower) || SENSITIVE_HEADER_PATTERN.test(lower);
}

/** @param {unknown} key */
export function isSensitiveFieldName(key) {
  if (typeof key !== 'string' || !key) return false;
  const lower = key.toLowerCase();
  const normalized = lower.replace(/[-_.\s]+/g, '');
  const withoutX = /^x[-_.]/.test(lower)
    ? lower.slice(2).replace(/[-_.\s]+/g, '')
    : (/^x[A-Z]/.test(key) ? key.slice(1).toLowerCase().replace(/[-_.\s]+/g, '') : normalized);
  for (const candidate of [normalized, withoutX]) {
    if (!candidate) continue;
    if (SENSITIVE_KEY_EXACT.has(candidate) || SENSITIVE_KEY_PATTERN.test(candidate)) {
      return true;
    }
  }
  return false;
}

/** @param {unknown} headers */
export function hasForbiddenMockHeaders(headers) {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return [];
  const bad = [];
  for (const name of Object.keys(headers)) {
    if (isSensitiveHeaderName(name)) bad.push(name);
  }
  return bad;
}

/** @param {string} value */
function redactUrlString(value) {
  let changed = false;
  let result = value.replace(/\b(https?:\/\/)([^/\s@]+):([^/\s@]+)@/gi, (_, proto) => {
    changed = true;
    return `${proto}${REDACTED_PLACEHOLDER}@`;
  });
  result = result.replace(/([?&])([A-Za-z0-9_.-]{1,64})=([^&#\s]*)/g, (full, sep, key) => {
    if (!isSensitiveFieldName(key)) return full;
    changed = true;
    return `${sep}${key}=${REDACTED_PLACEHOLDER}`;
  });
  return { value: result, changed };
}

/**
 * @param {unknown} value
 * @param {string} [pointer]
 * @param {string[]} [redacted]
 */
export function sanitizeString(value, pointer = 'body', redacted = []) {
  if (typeof value !== 'string' || !value) return value;
  let next = value;
  let changed = false;

  const jwtRe = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;
  if (jwtRe.test(next)) {
    next = next.replace(jwtRe, REDACTED_PLACEHOLDER);
    changed = true;
  }

  const bearerRe = /\b(bearer)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
  if (bearerRe.test(next)) {
    next = next.replace(bearerRe, (_, scheme) => `${scheme} ${REDACTED_PLACEHOLDER}`);
    changed = true;
  }

  const basicRe = /\b(basic)\s+([A-Za-z0-9+/]{4,}={0,2})(?=$|[\s;,"'])/gi;
  next = next.replace(basicRe, (full, scheme, token) => {
    if (!isBasicAuthBase64(token)) return full;
    changed = true;
    return `${scheme} ${REDACTED_PLACEHOLDER}`;
  });

  const keyRe = /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16})\b/g;
  if (keyRe.test(next)) {
    next = next.replace(keyRe, REDACTED_PLACEHOLDER);
    changed = true;
  }

  const headerLineRe = /(\b(?:cookie|set-cookie|authorization|x-api-key|x-auth-token|x-access-token|x-session|x-session-id|x-session-key|x-sid|api-key)\s*[:=]\s*)([^\r\n]+)/gi;
  if (headerLineRe.test(next)) {
    next = next.replace(headerLineRe, (_, prefix) => `${prefix}${REDACTED_PLACEHOLDER}`);
    changed = true;
  }

  const inlineKvRe = /((?:\b(?:jsessionid|phpsessid|connect\.sid|session[_-]?id|session[_-]?key|login[_-]?pwd)|(?:^|[\s;])(?:session|sid|pwd))\s*=\s*)([^\r\n;\s&,"']+)/gi;
  if (inlineKvRe.test(next)) {
    next = next.replace(inlineKvRe, (_, prefix) => `${prefix}${REDACTED_PLACEHOLDER}`);
    changed = true;
  }

  const urlClean = redactUrlString(next);
  if (urlClean.changed) {
    next = urlClean.value;
    changed = true;
  }

  if (changed && pointer) redacted.push(pointer);
  return next;
}

/**
 * @param {unknown} rawHeaders
 * @param {string[]} [redacted]
 * @returns {Record<string, string>}
 */
export function sanitizeHeaders(rawHeaders, redacted = []) {
  /** @type {Record<string, string>} */
  const safe = {};
  if (!rawHeaders || typeof rawHeaders !== 'object') return safe;
  for (const [name, rawValue] of Object.entries(rawHeaders)) {
    const lower = name.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) continue;
    if (isSensitiveHeaderName(lower)) {
      redacted.push(`headers.${lower}`);
      continue;
    }
    const text = Array.isArray(rawValue) ? rawValue.join(', ') : String(rawValue ?? '');
    safe[lower] = String(sanitizeString(text, `headers.${lower}`, redacted));
  }
  return safe;
}

/**
 * @param {any} value
 * @param {string} [pointer]
 * @param {string[]} [redacted]
 * @param {number} [depth]
 * @returns {any}
 */
export function sanitizeJsonValue(value, pointer = 'body', redacted = [], depth = 0) {
  if (depth > 32) return value;
  if (typeof value === 'string') return sanitizeString(value, pointer, redacted);
  if (Array.isArray(value)) {
    return value.map((item, idx) => sanitizeJsonValue(item, `${pointer}[${idx}]`, redacted, depth + 1));
  }
  if (!value || typeof value !== 'object') return value;
  /** @type {Record<string, any>} */
  const out = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const childPath = `${pointer}.${key}`;
    if (isSensitiveFieldName(key)) {
      if (child !== null && child !== undefined && child !== '') {
        redacted.push(childPath);
        out[key] = REDACTED_PLACEHOLDER;
      } else {
        out[key] = child;
      }
      continue;
    }
    out[key] = sanitizeJsonValue(child, childPath, redacted, depth + 1);
  }
  return out;
}

/**
 * 清洗一次真实接口响应（状态码、响应头、JSON 或文本体），返回可直接入仓的脱敏底稿与脱敏字段清单
 * @param {{ status?: number, headers?: Record<string, any>, body?: any, contentType?: string }} params
 */
export function sanitizeRecordedResponse({ status = 200, headers = {}, body, contentType }) {
  /** @type {string[]} */
  const redactedFields = [];
  const safeHeaders = sanitizeHeaders(headers, redactedFields);
  const effectiveContentType = contentType ?? safeHeaders['content-type'] ?? '';
  if (effectiveContentType && !safeHeaders['content-type']) {
    safeHeaders['content-type'] = effectiveContentType;
  }

  let sanitizedBody = body;
  if (Buffer.isBuffer(body)) {
    const text = body.toString('utf8');
    if (/\bjson\b/i.test(effectiveContentType)) {
      try {
        sanitizedBody = sanitizeJsonValue(JSON.parse(text), 'body', redactedFields);
      } catch {
        sanitizedBody = sanitizeString(text, 'body', redactedFields);
      }
    } else {
      sanitizedBody = sanitizeString(text, 'body', redactedFields);
    }
  } else if (typeof body === 'string') {
    if (/\bjson\b/i.test(effectiveContentType)) {
      try {
        sanitizedBody = sanitizeJsonValue(JSON.parse(body), 'body', redactedFields);
      } catch {
        sanitizedBody = sanitizeString(body, 'body', redactedFields);
      }
    } else {
      sanitizedBody = sanitizeString(body, 'body', redactedFields);
    }
  } else if (body !== undefined) {
    sanitizedBody = sanitizeJsonValue(body, 'body', redactedFields);
  }

  return {
    status: Number.isInteger(status) && status >= 100 && status <= 599 ? status : 200,
    headers: safeHeaders,
    body: sanitizedBody,
    redactedFields: [...new Set(redactedFields)],
  };
}
