// @ts-check
import { CORE_KNOWN_TOKEN_RE, CORE_URL_USERINFO_RE } from '@miyoo/schema/redaction';

const SENSITIVE_KEY_RE = /^(?:cookie|set-cookie|authorization|proxy-authorization|x-api-key|x-auth-token|x-access-token|x-figma-token|x-session-id|x-session-key|x-csrf-token|x-xsrf-token|viewtoken|reviewtoken|synctoken|sessionsecret|password|passwd|secret|token|apikey|accesskey|secretkey|privatekey)$/i;
const SENSITIVE_HEADER_TEXT_RE = /\b(cookie|set-cookie|authorization|proxy-authorization|x-api-key|x-auth-token|x-access-token|x-figma-token|x-session-id|x-session-key)\s*[:=]\s*[^\r\n;,]+/gi;
const BEARER_OR_BASIC_RE = /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const FIGMA_TOKEN_RE = /(?<![A-Za-z0-9_-])figd_[A-Za-z0-9_-]{16,}/g;
const KNOWN_TOKEN_RE = new RegExp(CORE_KNOWN_TOKEN_RE.source, 'g');
const URL_USERINFO_RE = new RegExp(CORE_URL_USERINFO_RE.source.replace('https?:\\/\\/', '(https?:\\/\\/)'), 'gi');

/**
 * 脱敏日志与错误对象/字符串中的 Cookie、Authorization、Bearer/Basic/JWT 及常见机密值。
 * @param {any} input
 * @param {readonly string[]} [secrets]
 * @returns {any}
 */
export function redactHeadersAndSecrets(input, secrets = []) {
  if (input === null || input === undefined) return input;
  if (input instanceof Error) {
    return redactHeadersAndSecrets(input.message, secrets);
  }
  if (typeof input === 'string') {
    let out = input
      .replace(SENSITIVE_HEADER_TEXT_RE, '$1: [REDACTED]')
      .replace(BEARER_OR_BASIC_RE, '$1 [REDACTED]')
      .replace(JWT_RE, '[REDACTED_JWT]')
      .replace(FIGMA_TOKEN_RE, '[REDACTED]')
      .replace(KNOWN_TOKEN_RE, '[REDACTED]')
      .replace(URL_USERINFO_RE, '$1[REDACTED]@');
    for (const secret of Array.isArray(secrets) ? secrets : []) {
      if (typeof secret === 'string' && secret.length >= 4) {
        out = out.split(secret).join('[REDACTED]');
      }
    }
    return out;
  }
  if (Array.isArray(input)) {
    return input.map(item => redactHeadersAndSecrets(item, secrets));
  }
  if (typeof input === 'object') {
    /** @type {Record<string, any>} */
    const out = {};
    for (const [key, value] of Object.entries(input)) {
      const compactKey = key.toLowerCase().replace(/[-_\s]+/g, '');
      if (SENSITIVE_KEY_RE.test(key) || SENSITIVE_KEY_RE.test(compactKey)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = redactHeadersAndSecrets(value, secrets);
      }
    }
    return out;
  }
  return input;
}
