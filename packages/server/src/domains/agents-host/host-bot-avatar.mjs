// @ts-check
import { createHash } from 'node:crypto';

export const DEFAULT_BOT_AVATAR_MAX_BYTES = 2 * 1024 * 1024;
export const MAX_AVATAR_DATA_URL_LENGTH = Math.ceil((DEFAULT_BOT_AVATAR_MAX_BYTES * 4) / 3) + 128;
export const BOT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const BOT_HOST_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const BOT_STATUS_SET = new Set(['available', 'busy', 'paused', 'offline']);
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/;
const SAFE_HTTP_URL_RE = /^https?:\/\/[^\s"'<>]+$/i;
const SAFE_BOT_AVATAR_API_RE = /^\/api\/agents\/bots\/avatar\?[A-Za-z0-9_%=&.:-]+$/;
const SAFE_CODE_WORK_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const ABSOLUTE_FS_PATH_RE = /(?:\/(?:Users|home|var|tmp|private|opt|etc|Volumes|mnt|root|srv)\/[^\s"'`<>)]+|[A-Za-z]:\\[^\s"'`<>)]+)/g;

export const AVATAR_CANDIDATES = Object.freeze([
  { filename: 'avatar.png', mimeType: 'image/png' },
  { filename: 'avatar.webp', mimeType: 'image/webp' },
  { filename: 'avatar.jpg', mimeType: 'image/jpeg' },
  { filename: 'avatar.jpeg', mimeType: 'image/jpeg' },
  { filename: 'avatar.gif', mimeType: 'image/gif' },
]);

export function hasAbsoluteFsPath(/** @type {unknown} */ text) {
  if (typeof text !== 'string' || !text) return false;
  ABSOLUTE_FS_PATH_RE.lastIndex = 0;
  return ABSOLUTE_FS_PATH_RE.test(text) || /^file:\/\//i.test(text.trim());
}

export function scrubBotTextPaths(/** @type {unknown} */ text) {
  if (typeof text !== 'string' || !text) return '';
  return text.replace(ABSOLUTE_FS_PATH_RE, '[path]');
}

export function normalizeBotCodeWork(/** @type {unknown} */ raw) {
  if (typeof raw !== 'string') return 'inline';
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || hasAbsoluteFsPath(cleaned) || !SAFE_CODE_WORK_RE.test(cleaned)) return 'inline';
  return cleaned;
}

export function sanitizeBotDescription(/** @type {unknown} */ raw, maxLen = 200) {
  if (typeof raw !== 'string') return '';
  const cleaned = scrubBotTextPaths(raw)
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

export function sanitizeBotAvatarUrl(/** @type {unknown} */ raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_AVATAR_DATA_URL_LENGTH) return null;
  if (hasAbsoluteFsPath(trimmed)) return null;
  if (SAFE_BOT_AVATAR_API_RE.test(trimmed)) return trimmed;
  if (SAFE_DATA_IMAGE_RE.test(trimmed)) return trimmed;
  if (SAFE_HTTP_URL_RE.test(trimmed)) return trimmed;
  return null;
}

export function normalizeBotStatus(/** @type {unknown} */ rawStatus, { paused = false } = {}) {
  if (paused === true) return 'paused';
  const normalized = typeof rawStatus === 'string' ? rawStatus.trim().toLowerCase() : '';
  if (BOT_STATUS_SET.has(normalized)) return normalized;
  if (normalized === 'idle' || normalized === 'ready' || normalized === 'online') return 'available';
  if (normalized === 'working' || normalized === 'running') return 'busy';
  return 'available';
}

/** @param {{ host?: any, id?: any }} opts */
export function buildBotAvatarUrl({ host, id }) {
  const safeHost = typeof host === 'string' ? host.trim().toLowerCase() : '';
  const safeId = typeof id === 'string' ? id.trim() : '';
  if (!BOT_HOST_RE.test(safeHost) || !BOT_ID_RE.test(safeId)) return null;
  return `/api/agents/bots/avatar?host=${encodeURIComponent(safeHost)}&id=${encodeURIComponent(safeId)}`;
}

/** @param {unknown} agentId */
export function parseBotAgentId(agentId) {
  if (typeof agentId !== 'string') return null;
  const match = /^bot:([a-z0-9_-]+):([A-Za-z0-9._:-]{1,128})$/i.exec(agentId.trim());
  if (!match) return null;
  const host = match[1].toLowerCase();
  const id = match[2];
  if (!BOT_HOST_RE.test(host) || !BOT_ID_RE.test(id)) return null;
  return { host, id };
}

/** @param {any} entry */
export function resolveBotAvatarUrlForAgent(entry) {
  const existing = sanitizeBotAvatarUrl(entry?.avatarUrl ?? null);
  if (existing) return existing;
  const parsed = parseBotAgentId(entry?.agentId);
  if (parsed) return buildBotAvatarUrl(parsed);
  if (typeof entry?.botId === 'string' && entry.botId.trim()) {
    const host = typeof entry?.host === 'string' && entry.host.trim()
      ? entry.host
      : (typeof entry?.agentType === 'string' && entry.agentType.trim() ? entry.agentType : 'orca');
    return buildBotAvatarUrl({ host, id: entry.botId });
  }
  return null;
}

export function buildBotAgentId(/** @type {unknown} */ host, /** @type {unknown} */ botId) {
  const safeHost = String(host ?? 'host').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '') || 'host';
  const safeId = String(botId ?? '').trim().replace(/[^A-Za-z0-9._:-]+/g, '-').replace(/^-+|-+$/g, '');
  const candidate = `bot:${safeHost}:${safeId}`;
  if (safeId && candidate.length <= 64) return candidate;
  const digest = createHash('sha256').update(`${safeHost}:${String(botId ?? '')}`).digest('hex').slice(0, 16);
  return `bot:${safeHost}:${digest}`.slice(0, 64);
}
