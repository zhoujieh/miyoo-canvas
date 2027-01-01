// @ts-check
import { CORE_KNOWN_TOKEN_RE, CORE_URL_USERINFO_RE } from '../redaction.mjs';

const SENSITIVE_HEADER_TEXT_RE = /\b(cookie|set-cookie|authorization|proxy-authorization|x-api-key|x-auth-token|x-access-token|x-figma-token|x-session-id|x-session-key)\s*[:=]\s*[^\r\n;,]+/gi;
const BEARER_OR_BASIC_RE = /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const FIGMA_TOKEN_RE = /(?<![A-Za-z0-9_-])figd_[A-Za-z0-9_-]{16,}/g;
const KNOWN_TOKEN_RE = new RegExp(CORE_KNOWN_TOKEN_RE.source, 'g');
const URL_USERINFO_RE = new RegExp(CORE_URL_USERINFO_RE.source.replace('https?:\\/\\/', '(https?:\\/\\/)'), 'gi');

export const STRIPPED_ORCA_PARENT_ENV_KEYS = Object.freeze([
  'ORCA_AGENT_SESSION_ID',
  'ORCA_SESSION_ID',
  'ORCA_TERMINAL_HANDLE',
  'ORCA_DISPATCH_ID',
  'ORCA_RUN_ID',
  'ORCA_BOT_ID',
  'ORCA_BOT_TOOLS_TOKEN',
  'ORCA_AGENT_SESSION_SPAWN_TOKEN',
  'ORCA_STRUCTURED_SESSION',
  'ORCA_CHAT_SCRATCH_DIR',
]);

/**
 * 剥离继承自父会话/Bot 的 Orca 身份变量，保留定位本机 Orca 所需的环境配置。
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [baseEnv]
 * @returns {Record<string, string | undefined>}
 */
export function buildSanitizedOrcaEnv(baseEnv = process.env) {
  /** @type {Record<string, string | undefined>} */
  const next = { ...(baseEnv ?? {}) };
  for (const key of STRIPPED_ORCA_PARENT_ENV_KEYS) delete next[key];
  return next;
}

/**
 * 脱敏宿主机日志与错误文本中的敏感头、Bearer/JWT、常见 Token 与 URL 凭据。
 * @param {unknown} input
 * @returns {string}
 */
export function redactHostText(input) {
  const raw = input instanceof Error ? input.message : String(input ?? '');
  return raw
    .replace(SENSITIVE_HEADER_TEXT_RE, '$1: [REDACTED]')
    .replace(BEARER_OR_BASIC_RE, '$1 [REDACTED]')
    .replace(JWT_RE, '[REDACTED_JWT]')
    .replace(FIGMA_TOKEN_RE, '[REDACTED]')
    .replace(KNOWN_TOKEN_RE, '[REDACTED]')
    .replace(URL_USERINFO_RE, '$1[REDACTED]@');
}
