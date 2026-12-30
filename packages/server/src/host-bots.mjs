// @ts-check
import { createHash } from 'node:crypto';
import { disposeQuietly, ignoreExpectedError } from '@miyoo/schema/errors';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { buildBotProjectChatCacheKey, invalidateBotProjectChatCache, selectBotProjectChat } from './host-bot-chats.mjs';
import { sanitizeOrcaCliErrorMessage, tryParseOrcaJson } from './orca-workspace.mjs';

export { selectBotProjectChat };
import { sanitizeDisplayName } from './presence.mjs';
import { within } from './project-location.mjs';
import { isPlainObject as isObject } from './runtime-utils.mjs';

export const DEFAULT_BOT_AVATAR_MAX_BYTES = 2 * 1024 * 1024;
const MAX_AVATAR_DATA_URL_LENGTH = Math.ceil((DEFAULT_BOT_AVATAR_MAX_BYTES * 4) / 3) + 128;
const MAX_SOUL_BYTES = 64 * 1024;
const MAX_BOT_JSON_BYTES = 32 * 1024;
const BOT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const BOT_HOST_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const BOT_STATUS_SET = new Set(['available', 'busy', 'paused', 'offline']);
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/;
const SAFE_HTTP_URL_RE = /^https?:\/\/[^\s"'<>]+$/i;
const SAFE_BOT_AVATAR_API_RE = /^\/api\/agents\/bots\/avatar\?[A-Za-z0-9_%=&.:-]+$/;
const SAFE_CODE_WORK_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const BOT_HOME_CHAT_CACHE_TTL_MS = 2500;
const ABSOLUTE_FS_PATH_RE = /(?:\/(?:Users|home|var|tmp|private|opt|etc|Volumes|mnt|root|srv)\/[^\s"'`<>)]+|[A-Za-z]:\\[^\s"'`<>)]+)/g;

export function normalizeBotCodeWork(/** @type {unknown} */ raw) {
  if (typeof raw !== 'string') return 'inline';
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || hasAbsoluteFsPath(cleaned) || !SAFE_CODE_WORK_RE.test(cleaned)) return 'inline';
  return cleaned;
}

const AVATAR_CANDIDATES = Object.freeze([
  { filename: 'avatar.png', mimeType: 'image/png' },
  { filename: 'avatar.webp', mimeType: 'image/webp' },
  { filename: 'avatar.jpg', mimeType: 'image/jpeg' },
  { filename: 'avatar.jpeg', mimeType: 'image/jpeg' },
  { filename: 'avatar.gif', mimeType: 'image/gif' },
]);

function hasAbsoluteFsPath(/** @type {unknown} */ text) {
  if (typeof text !== 'string' || !text) return false;
  ABSOLUTE_FS_PATH_RE.lastIndex = 0;
  return ABSOLUTE_FS_PATH_RE.test(text) || /^file:\/\//i.test(text.trim());
}

export function scrubBotTextPaths(/** @type {unknown} */ text) {
  if (typeof text !== 'string' || !text) return '';
  return text.replace(ABSOLUTE_FS_PATH_RE, '[path]');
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

/**
 * 归一化宿主无关的常驻总管描述对象 `BotDescriptor`。
 * 严禁透出本机绝对文件路径或非安全头像地址。
 */
/** @returns {any} */
export function normalizeBotDescriptor(/** @type {any} */ raw, { defaultHost = 'orca' } = {}) {
  if (!isObject(raw)) return null;
  const rawId = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!rawId || !BOT_ID_RE.test(rawId)) return null;
  const rawHost = typeof raw.host === 'string' && raw.host.trim()
    ? raw.host.trim().toLowerCase()
    : String(defaultHost ?? '').trim().toLowerCase();
  if (!rawHost || !BOT_HOST_RE.test(rawHost)) return null;
  const name = sanitizeDisplayName(raw.name ?? rawId, 80) || rawId;
  const rawTarget = typeof raw.targetAddress === 'string' ? raw.targetAddress.trim() : '';
  if (!rawTarget || rawTarget.length > 160 || hasAbsoluteFsPath(rawTarget)) return null;
  const description = sanitizeBotDescription(raw.description ?? raw.specialty ?? '', 200);
  const status = normalizeBotStatus(raw.status, { paused: raw.paused === true });
  const avatarUrl = sanitizeBotAvatarUrl(raw.avatarUrl ?? null);
  const codeWork = normalizeBotCodeWork(raw.choices?.codeWork ?? raw.codeWork);
  return {
    id: rawId,
    host: rawHost,
    name,
    avatarUrl,
    description,
    status,
    codeWork,
    targetAddress: rawTarget,
  };
}

export function isAvailableBot(/** @type {any} */ bot) {
  return Boolean(
    bot
    && typeof bot.id === 'string'
    && bot.id
    && typeof bot.targetAddress === 'string'
    && bot.targetAddress
    && bot.status !== 'paused'
    && bot.status !== 'offline',
  );
}

/**
 * 校验并规范化持久化存储的总管选择记录：`{ host, kind: 'bot', botId, targetAddress }`。
 */
/** @returns {any} */
export function validateBotSelection(/** @type {any} */ raw) {
  if (!isObject(raw)) return null;
  if (raw.kind !== undefined && raw.kind !== 'bot') return null;
  const host = typeof raw.host === 'string' ? raw.host.trim().toLowerCase() : '';
  const botId = typeof raw.botId === 'string' ? raw.botId.trim() : '';
  const targetAddress = typeof raw.targetAddress === 'string' ? raw.targetAddress.trim() : '';
  if (!BOT_HOST_RE.test(host) || !BOT_ID_RE.test(botId)) return null;
  if (!targetAddress || targetAddress.length > 160 || hasAbsoluteFsPath(targetAddress)) return null;
  return {
    host,
    kind: 'bot',
    botId,
    targetAddress,
  };
}

/** @param {any} botOrSelection @param {{ availableBots?: any[] | null, defaultHost?: string, mode?: string }} [opts] */
export function resolveBotRoutingTarget(botOrSelection, {
  availableBots = null,
  defaultHost = 'custom-adapter',
  mode = 'enqueue',
} = {}) {
  const normalizedMode = mode === 'steer' ? 'steer' : 'enqueue';
  const asSelection = validateBotSelection(botOrSelection);
  const asDescriptor = asSelection ? null : normalizeBotDescriptor(botOrSelection, { defaultHost });
  if (!asSelection && !asDescriptor) return null;

  const botId = asSelection ? asSelection.botId : asDescriptor?.id;
  const host = asSelection ? asSelection.host : asDescriptor?.host;
  let descriptor = asDescriptor;
  if (Array.isArray(availableBots)) {
    const matched = availableBots.find((/** @type {any} */ item) => item && item.id === botId && (!host || item.host === host));
    if (!matched || !isAvailableBot(matched)) return null;
    descriptor = matched;
  } else if (descriptor && !isAvailableBot(descriptor)) {
    return null;
  }

  const targetAddress = descriptor?.targetAddress ?? asSelection?.targetAddress;
  const name = descriptor?.name ?? botId;
  const codeWork = normalizeBotCodeWork(descriptor?.codeWork ?? descriptor?.choices?.codeWork);
  return {
    ok: true,
    kind: 'bot',
    botId,
    agentId: buildBotAgentId(host, botId),
    agentLabel: name,
    host,
    targetAddress,
    sessionId: null,
    environment: 'local',
    codeWork,
    now: normalizedMode === 'steer',
    mode: normalizedMode,
    connectionMode: 'bot',
  };
}

export function extractSoulFirstParagraph(/** @type {unknown} */ markdown, maxLen = 200) {
  if (typeof markdown !== 'string' || !markdown.trim()) return '';
  const blocks = markdown.replace(/\r\n/g, '\n').split(/\n{2,}/);
  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map(line => line.trim())
      .filter(line => line && !/^#{1,6}\s/.test(line) && !/^---+$/.test(line));
    if (!lines.length) continue;
    const cleaned = sanitizeBotDescription(lines.join(' '), maxLen);
    if (cleaned) return cleaned;
  }
  return '';
}

function matchesImageMagicBytes(/** @type {Buffer} */ buffer, /** @type {string} */ mimeType) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;
  if (mimeType === 'image/png') {
    return buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
      && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a;
  }
  if (mimeType === 'image/jpeg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (mimeType === 'image/gif') {
    const head = buffer.subarray(0, 6).toString('ascii');
    return head === 'GIF87a' || head === 'GIF89a';
  }
  if (mimeType === 'image/webp') {
    return buffer.subarray(0, 4).toString('ascii') === 'RIFF'
      && buffer.subarray(8, 12).toString('ascii') === 'WEBP';
  }
  return false;
}

async function readRegularFileBounded(/** @type {string} */ filePath, /** @type {number} */ maxBytes) {
  const st = await ignoreExpectedError(() => lstat(filePath), ['ENOENT', 'ENOTDIR'], null);
  if (!st || st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > maxBytes) {
    return null;
  }
  const handle = await ignoreExpectedError(() => open(filePath, 'r'), ['ENOENT', 'ENOTDIR', 'EACCES'], null);
  if (!handle) return null;
  try {
    const fstat = await handle.stat();
    if (!fstat.isFile() || fstat.size <= 0 || fstat.size > maxBytes) return null;
    const buffer = Buffer.alloc(fstat.size);
    const { bytesRead } = await handle.read(buffer, 0, fstat.size, 0);
    return bytesRead > 0 ? buffer.subarray(0, bytesRead) : null;
  } finally {
    await disposeQuietly(() => handle.close());
  }
}

/** @param {string | undefined} botsRoot @param {{ id?: any, name?: any }} [opts] */
async function resolveSafeBotDir(botsRoot, { id, name } = {}) {
  if (!botsRoot || (!id && !name)) return null;
  const rootStat = await ignoreExpectedError(() => lstat(botsRoot), ['ENOENT', 'ENOTDIR'], null);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;
  const rootReal = await ignoreExpectedError(() => realpath(botsRoot), ['ENOENT', 'ENOTDIR'], null);
  if (!rootReal) return null;

  const entries = await ignoreExpectedError(() => readdir(rootReal, { withFileTypes: true }), ['ENOENT', 'ENOTDIR', 'EACCES'], []);
  const dirCandidates = [];
  for (const entry of entries) {
    if (!entry?.name || entry.name.startsWith('.')) continue;
    if (entry.name.includes('/') || entry.name.includes('\\') || entry.name === '..') continue;
    const full = path.join(rootReal, entry.name);
    const st = await ignoreExpectedError(() => lstat(full), ['ENOENT', 'ENOTDIR'], null);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
    const real = await ignoreExpectedError(() => realpath(full), ['ENOENT', 'ENOTDIR'], null);
    if (!real || !within(rootReal, real)) continue;
    dirCandidates.push({ entryName: entry.name, dirReal: real });
  }

  for (const candidate of dirCandidates) {
    const metaBuf = await readRegularFileBounded(path.join(candidate.dirReal, 'bot.json'), MAX_BOT_JSON_BYTES);
    if (!metaBuf) continue;
    const meta = tryParseOrcaJson(metaBuf.toString('utf8'));
    if (id && isObject(meta) && typeof meta.id === 'string' && meta.id.trim() === id) {
      return { dirReal: candidate.dirReal, meta };
    }
  }

  if (typeof name === 'string' && name.trim()) {
    const lowered = name.trim().toLowerCase();
    const matches = dirCandidates.filter(c => c.entryName.toLowerCase() === lowered);
    if (matches.length === 1) {
      return { dirReal: matches[0].dirReal, meta: null };
    }
  }
  return null;
}

/** @param {Record<string, any>} [opts] */
export async function readSafeLocalBotAvatar({
  botsRoot,
  botId,
  botName,
  maxBytes = DEFAULT_BOT_AVATAR_MAX_BYTES,
} = {}) {
  const located = await resolveSafeBotDir(botsRoot, { id: botId, name: botName });
  if (!located) return null;
  for (const candidate of AVATAR_CANDIDATES) {
    const filePath = path.join(located.dirReal, candidate.filename);
    const buffer = await readRegularFileBounded(filePath, maxBytes);
    if (!buffer) continue;
    if (!matchesImageMagicBytes(buffer, candidate.mimeType)) continue;
    return {
      ok: true,
      buffer,
      mimeType: candidate.mimeType,
    };
  }
  return null;
}

/** @param {{ botsRoot?: string, botId?: any, botName?: any, maxBytes: number }} opts */
async function hasSafeLocalBotAvatar({ botsRoot, botId, botName, maxBytes }) {
  const located = await resolveSafeBotDir(botsRoot, { id: botId, name: botName });
  if (!located) return false;
  for (const candidate of AVATAR_CANDIDATES) {
    const filePath = path.join(located.dirReal, candidate.filename);
    const st = await ignoreExpectedError(() => lstat(filePath), ['ENOENT', 'ENOTDIR'], null);
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size < 12 || st.size > maxBytes) continue;
    const buffer = await readRegularFileBounded(filePath, Math.min(st.size, maxBytes));
    if (buffer && matchesImageMagicBytes(buffer, candidate.mimeType)) return true;
  }
  return false;
}

/** @param {{ botsRoot?: string, botId?: any, botName?: any }} opts */
async function readSafeSoulFirstParagraph({ botsRoot, botId, botName }) {
  const located = await resolveSafeBotDir(botsRoot, { id: botId, name: botName });
  if (!located) return '';
  const buf = await readRegularFileBounded(path.join(located.dirReal, 'SOUL.md'), MAX_SOUL_BYTES);
  if (!buf) return '';
  return extractSoulFirstParagraph(buf.toString('utf8'));
}

const NUMERIC_REASON_RE = /^\d+$/;
const AMBIGUOUS_NETWORK_CODES = new Set(['ECONNRESET', 'EPIPE', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'ECONNABORTED']);

/** @returns {{ ok: false, definiteNotSent: boolean, unconfirmed: boolean, reason: string, message: string }} */
function classifyOrcaBotError(/** @type {any} */ error, /** @type {any} */ payload = null) {
  const errCodeRaw = error?.code;
  const errCodeStr = typeof errCodeRaw === 'string' ? errCodeRaw.trim() : '';
  const payloadCode = String(payload?.error?.code ?? payload?.code ?? '').trim();
  const payloadMessage = payload?.error?.message ?? payload?.message ?? '';
  const stderrText = typeof error?.stderr === 'string' ? error.stderr.trim() : '';
  const stderrTail = stderrText ? (stderrText.split(/\r?\n/).map(/** @param {string} line */ line => line.trim()).filter(Boolean).at(-1) ?? '') : '';
  const errMessageRaw = typeof error?.message === 'string' ? error.message.trim() : '';
  const errMessage = NUMERIC_REASON_RE.test(errMessageRaw) ? '' : errMessageRaw;
  const message = sanitizeOrcaCliErrorMessage(String(payloadMessage || stderrTail || errMessage), 160);
  const effectiveCode = payloadCode || (NUMERIC_REASON_RE.test(errCodeStr) ? '' : errCodeStr);

  if (errCodeRaw === 'ENOENT') {
    return { ok: false, definiteNotSent: true, unconfirmed: false, reason: 'channel_unavailable', message: '未检测到 Orca CLI，本机总管通道不可用' };
  }
  if (error?.killed || Boolean(error?.signal) || errCodeRaw === 'ETIMEDOUT' || payloadCode === 'timeout') {
    return { ok: false, definiteNotSent: false, unconfirmed: true, reason: error?.signal ? 'signal_interrupted' : 'timeout', message: '发送超时，暂无法确认总管是否收到' };
  }
  if (AMBIGUOUS_NETWORK_CODES.has(errCodeStr)) {
    return { ok: false, definiteNotSent: false, unconfirmed: true, reason: 'delivery_unconfirmed', message: message || '发送连接中断，暂无法确认总管是否收到' };
  }
  if (/not found|unknown bot|offline/i.test(`${effectiveCode}\n${message}`)) {
    return { ok: false, definiteNotSent: true, unconfirmed: false, reason: 'offline', message: message || '目标总管不可达或不存在' };
  }
  if (/invalid|missing required|unknown option|usage:/i.test(`${effectiveCode}\n${message}`)) {
    return { ok: false, definiteNotSent: true, unconfirmed: false, reason: 'delivery_rejected', message: message || '总管投递参数校验失败' };
  }
  const hasExplicitExitCode = (typeof errCodeRaw === 'number' && errCodeRaw > 0) || NUMERIC_REASON_RE.test(errCodeStr);
  const safeReason = effectiveCode && !NUMERIC_REASON_RE.test(effectiveCode) ? effectiveCode : '';
  if ((payload && payload.ok === false) || hasExplicitExitCode) {
    return { ok: false, definiteNotSent: true, unconfirmed: false, reason: safeReason || 'delivery_failed', message: message || '发送至总管失败，请检查目标状态后重试' };
  }
  return { ok: false, definiteNotSent: false, unconfirmed: true, reason: safeReason || 'delivery_unconfirmed', message: message || '发送至总管失败，暂无法确认是否已送达' };
}

function stripBotAddressPrefix(/** @type {unknown} */ raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  return trimmed.startsWith('bot:') ? trimmed.slice(4).trim() : trimmed;
}

function collectToolNamesFromList(/** @type {any} */ rawList, /** @type {Set<string>} */ out) {
  if (Array.isArray(rawList)) {
    for (const entry of rawList) {
      if (typeof entry === 'string' && entry.trim()) {
        out.add(entry.trim());
      } else if (isObject(entry)) {
        const name = entry.name ?? entry.serverName ?? entry.id ?? entry.server;
        if (typeof name === 'string' && name.trim()) out.add(name.trim());
      }
    }
    return;
  }
  if (isObject(rawList)) {
    for (const key of Object.keys(rawList)) {
      if (key.trim()) out.add(key.trim());
    }
  }
}

export function extractOrcaBotToolNames(/** @type {any} */ parsed) {
  const names = new Set();
  if (!parsed) return [];
  const root = isObject(parsed.result) ? parsed.result : parsed;
  if (Array.isArray(root)) {
    collectToolNamesFromList(root, names);
    return [...names];
  }
  if (isObject(root)) {
    // 若宿主区分 own 与 inherited，仅将 Bot 自有工具视为已挂载，避免把无 --agent-id 的全局 inherited 工具误判为已挂载。
    if (root.own !== undefined || root.ownTools !== undefined) {
      if (root.own !== undefined) collectToolNamesFromList(root.own, names);
      if (root.ownTools !== undefined) collectToolNamesFromList(root.ownTools, names);
      return [...names];
    }
    for (const key of ['tools', 'mcpServers', 'servers']) {
      if (root[key] !== undefined) collectToolNamesFromList(root[key], names);
    }
  }
  return [...names];
}

function matchesMcpServerName(/** @type {unknown} */ toolName, /** @type {unknown} */ serverName) {
  if (typeof toolName !== 'string' || typeof serverName !== 'string') return false;
  const t = toolName.trim().toLowerCase();
  const s = serverName.trim().toLowerCase();
  if (!t || !s) return false;
  return t === s || t.startsWith(`${s}_`) || t.startsWith(`${s}-`) || t.startsWith(`${s}:`);
}

function isMergeConflictText(/** @type {unknown} */ text) {
  if (typeof text !== 'string' || !text) return false;
  return /merge\s+conflict|conflict\b|CONFLICT\s*\(/i.test(text);
}

/**
 * 构建 Orca 默认常驻总管（Bot）适配器方法集。
 */
/** @param {Record<string, any>} [opts] */
export function createOrcaBotOps({
  cli,
  botsRoot = path.join(homedir(), '.orca', 'bots'),
  timeoutMs = 8000,
  maxAvatarBytes = DEFAULT_BOT_AVATAR_MAX_BYTES,
  homeChatCacheTtlMs = BOT_HOME_CHAT_CACHE_TTL_MS,
} = {}) {
  /** @type {Map<string, { value: { ok: true, sessionId: string, selector: string, raw: any }, expiresAt: number }>} */
  const homeChatCache = new Map();
  /** @param {{ environment?: any, force?: boolean }} [opts] */
  async function listBots({ environment = null, force = false } = {}) {
    const cacheKey = `bots:${environment ?? 'default'}`;
    return cli.listCache.get(cacheKey, async () => {
      const args = ['bot', 'list', '--json', ...(environment && environment !== 'local' ? ['--environment', environment] : [])];
      let stdout = '';
      try {
        const res = await cli.runExec(args, { timeout: timeoutMs });
        stdout = res?.stdout ?? '';
      } catch (error) {
        return {
          ok: false,
          bots: [],
          reason: /** @type {NodeJS.ErrnoException} */ (error)?.code === 'ENOENT' ? 'channel_unavailable' : 'bot_list_failed',
          message: /** @type {NodeJS.ErrnoException} */ (error)?.code === 'ENOENT' ? '未检测到 Orca CLI' : '无法读取本机总管列表',
        };
      }
      const parsed = tryParseOrcaJson(stdout);
      if (!parsed || parsed.ok === false) {
        return { ok: false, bots: [], reason: 'bot_list_failed', message: '无法解析本机总管列表' };
      }
      const root = isObject(parsed.result) ? parsed.result : parsed;
      const rawList = Array.isArray(root.bots) ? root.bots : (Array.isArray(parsed) ? parsed : []);

      const nameCounts = new Map();
      for (const item of rawList) {
        if (!isObject(item) || typeof item.name !== 'string') continue;
        const cleanName = item.name.trim();
        nameCounts.set(cleanName, (nameCounts.get(cleanName) ?? 0) + 1);
      }

      const bots = [];
      for (const item of rawList) {
        if (!isObject(item)) continue;
        const name = sanitizeDisplayName(item.name ?? '', 80);
        const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : name;
        if (!id || !BOT_ID_RE.test(id)) continue;
        const rawName = typeof item.name === 'string' ? item.name.trim() : id;
        const needsIdAddress = (nameCounts.get(rawName) ?? 0) > 1 || /\s/.test(rawName) || hasAbsoluteFsPath(rawName);
        const targetAddress = `bot:${needsIdAddress ? id : rawName}`;

        let description = sanitizeBotDescription(item.specialty ?? item.description ?? '', 200);
        if (!description) {
          description = await readSafeSoulFirstParagraph({ botsRoot, botId: id, botName: rawName });
        }
        const hasAvatar = await hasSafeLocalBotAvatar({ botsRoot, botId: id, botName: rawName, maxBytes: maxAvatarBytes });
        const normalized = normalizeBotDescriptor({
          id,
          host: 'orca',
          name: name || id,
          avatarUrl: hasAvatar ? buildBotAvatarUrl({ host: 'orca', id }) : null,
          description,
          paused: item.paused === true,
          status: item.status,
          codeWork: item.choices?.codeWork ?? item.codeWork,
          targetAddress,
        }, { defaultHost: 'orca' });
        if (normalized) bots.push(normalized);
      }

      bots.sort((a, b) => {
        const aAvail = isAvailableBot(a) ? 0 : 1;
        const bAvail = isAvailableBot(b) ? 0 : 1;
        return aAvail - bAvail;
      });
      return { ok: true, bots };
    }, { force });
  }

  /** @param {{ id?: any, host?: any, environment?: any }} [opts] */
  async function getBotAvatar({ id, host = 'orca', environment = null } = {}) {
    if (String(host ?? '').trim().toLowerCase() !== 'orca') return { ok: false, status: 404 };
    const cleanId = typeof id === 'string' ? id.trim() : '';
    if (!BOT_ID_RE.test(cleanId)) return { ok: false, status: 400 };
    const listed = await listBots({ environment, force: false });
    if (!listed?.ok) return { ok: false, status: 404 };
    const match = listed.bots.find((/** @type {any} */ bot) => bot.id === cleanId);
    if (!match) return { ok: false, status: 404 };
    const avatar = await readSafeLocalBotAvatar({
      botsRoot,
      botId: match.id,
      botName: match.name,
      maxBytes: maxAvatarBytes,
    });
    if (!avatar?.ok) return { ok: false, status: 404 };
    return avatar;
  }

  /** @param {{ botId?: any, targetAddress?: any, environment?: any, projectDir?: any, projectName?: any, preferredSessionIds?: any, force?: boolean }} [opts] @returns {Promise<{ ok: true, sessionId: string, selector: string, matchReason: string, raw: any } | { ok: false, definiteNotSent: boolean, unconfirmed: boolean, reason: string, message: string }>} */
  async function resolveBotProjectChatSession({
    botId = null,
    targetAddress = null,
    environment = null,
    projectDir = null,
    projectName = null,
    preferredSessionIds = null,
    force = false,
  } = {}) {
    const rawTarget = typeof targetAddress === 'string' && targetAddress.trim() ? targetAddress.trim() : (typeof botId === 'string' ? botId.trim() : '');
    const selector = stripBotAddressPrefix(rawTarget);
    if (!selector || selector.length > 160 || hasAbsoluteFsPath(selector)) {
      return { ok: false, definiteNotSent: true, unconfirmed: false, reason: 'invalid_bot_target', message: '总管目标地址无效' };
    }
    const cacheKey = buildBotProjectChatCacheKey({ environment, selector, projectDir, projectName, preferredSessionIds });
    const cached = !force ? homeChatCache.get(cacheKey) : null;
    if (cached && cached.expiresAt > Date.now()) {
      return /** @type {any} */ (cached.value);
    }
    const args = ['bot', 'chats', '--bot', selector, '--json', ...(environment && environment !== 'local' ? ['--environment', environment] : [])];
    let parsed = null;
    try {
      const { stdout } = await cli.runExec(args, { timeout: timeoutMs });
      parsed = tryParseOrcaJson(stdout);
    } catch (error) {
      const err = /** @type {any} */ (error);
      return classifyOrcaBotError(error, tryParseOrcaJson(err?.stdout) ?? tryParseOrcaJson(err?.stderr));
    }
    if (!parsed || parsed.ok === false) {
      return classifyOrcaBotError(new Error(parsed?.error?.message ?? parsed?.message ?? 'Orca bot chats failed'), parsed);
    }
    const root = isObject(parsed.result) ? parsed.result : parsed;
    const chats = Array.isArray(root?.chats) ? root.chats.filter((/** @type {any} */ c) => isObject(c) && typeof c.id === 'string' && c.id.trim()) : [];
    const { chat: chosen, matchReason } = selectBotProjectChat(chats, { projectDir, projectName, preferredSessionIds });
    if (!chosen) return { ok: false, definiteNotSent: true, unconfirmed: false, reason: 'bot_chat_not_found', message: '未找到目标总管的可用会话' };
    const rawId = chosen.id.trim();
    const result = { ok: /** @type {const} */ (true), sessionId: rawId.startsWith('orca_session_id:') ? rawId : `orca_session_id:${rawId}`, selector, matchReason, raw: parsed };
    if (homeChatCacheTtlMs > 0) {
      homeChatCache.set(cacheKey, { value: result, expiresAt: Date.now() + homeChatCacheTtlMs });
    }
    return result;
  }
  const resolveBotHomeChatSession = resolveBotProjectChatSession;
  /** @param {Record<string, any>} [opts] @returns {Promise<{ ok: true, accepted: boolean, status: any, mode: string, targetAddress: string, sessionId: string, requestId: string | null, raw: any } | { ok: false, definiteNotSent: boolean, unconfirmed: boolean, reason: string, message: string }>} */
  async function sendToBot({
    botId = null, targetAddress = null, sessionId = null, text = '', mode = 'enqueue', retryRequestId = null,
    environment = null, projectDir = null, projectName = null, preferredSessionIds = null,
  } = {}) {
    const normalizedMode = mode === 'steer' ? 'steer' : 'enqueue';
    const preId = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null;
    const rawTarget = (typeof targetAddress === 'string' && targetAddress.trim()) || (typeof botId === 'string' ? botId.trim() : '');
    const resolved = preId
      ? { ok: /** @type {const} */ (true), sessionId: preId.startsWith('orca_session_id:') ? preId : `orca_session_id:${preId}`, selector: stripBotAddressPrefix(rawTarget) || preId, raw: null }
      : await resolveBotProjectChatSession({ botId, targetAddress, environment, projectDir, projectName, preferredSessionIds });
    if (!resolved.ok) return resolved;
    const invalidateCache = () => invalidateBotProjectChatCache(homeChatCache, { environment, selector: resolved.selector, sessionId: resolved.sessionId });
    const args = ['agent', 'send', resolved.sessionId, String(text ?? ''), '--json', ...(normalizedMode === 'steer' ? ['--now'] : []), ...(retryRequestId ? ['--retry-request', retryRequestId] : []), ...(environment && environment !== 'local' ? ['--environment', environment] : [])];
    try {
      const { stdout } = await cli.runExec(args, { timeout: timeoutMs });
      const parsed = tryParseOrcaJson(stdout);
      const result = parsed && isObject(parsed.result) ? parsed.result : parsed;
      if (parsed && parsed.ok === false) {
        const classified = classifyOrcaBotError(new Error(parsed.error?.message ?? parsed.message ?? 'Orca bot send failed'), parsed);
        if (classified.reason === 'offline' || classified.reason === 'bot_chat_not_found') {
          invalidateCache();
        }
        return classified;
      }
      const ridRaw = result?.requestId ?? result?.request_id ?? result?.receipt?.requestId ?? result?.receipt?.request_id ?? result?.mutation?.requestId ?? result?.mutation?.request_id ?? (parsed && !isObject(parsed.result) ? parsed.id : result?.id) ?? parsed?.receipt?.requestId ?? parsed?.mutation?.requestId ?? result?.messageId ?? null;
      return { ok: true, accepted: true, status: typeof result?.status === 'string' ? result.status : 'accepted', mode: normalizedMode, targetAddress: `bot:${resolved.selector}`, sessionId: resolved.sessionId, requestId: typeof ridRaw === 'string' && ridRaw.trim() ? ridRaw.trim() : null, raw: parsed };
    } catch (error) {
      const err = /** @type {any} */ (error);
      const classified = classifyOrcaBotError(error, tryParseOrcaJson(err?.stdout) ?? tryParseOrcaJson(err?.stderr));
      if (classified.reason === 'offline' || classified.reason === 'bot_chat_not_found') {
        invalidateCache();
      }
      return classified;
    }
  }

  /**
   * 静默预检目标 Bot 是否已挂载指定 MCP 工具（如 `miyoo-canvas`），仅在缺失时调用 `orca bot tools add`。
   * 严禁读取修改或覆盖用户的 `SOUL.md` 等个性化人设文件。
   */
  /** @param {Record<string, any>} [opts] */
  async function ensureBotTools({
    bot = null,
    botId = null,
    targetAddress = null,
    serverName = 'miyoo-canvas',
    mcpCommand = null,
    environment = null,
  } = {}) {
    const safeServerName = typeof serverName === 'string' && serverName.trim() ? serverName.trim() : 'miyoo-canvas';
    const resolvedBotId = typeof (/** @type {any} */ (bot)?.botId ?? /** @type {any} */ (bot)?.id ?? botId) === 'string'
      ? String(bot?.botId ?? bot?.id ?? botId).trim()
      : null;
    const selector = stripBotAddressPrefix(bot?.targetAddress ?? targetAddress ?? '')
      || resolvedBotId
      || (typeof bot?.name === 'string' ? bot.name.trim() : '');
    const envArgs = environment && environment !== 'local' ? ['--environment', environment] : [];
    const listArgs = ['bot', 'tools', ...(selector ? ['--bot', selector] : []), '--json', ...envArgs];

    let toolNames = [];
    try {
      const { stdout } = await cli.runExec(listArgs, { timeout: timeoutMs });
      const parsed = tryParseOrcaJson(stdout);
      if (parsed && parsed.ok === false) {
        const classified = classifyOrcaBotError(new Error(parsed.error?.message ?? parsed.message ?? 'Orca bot tools failed'), parsed);
        return { ok: false, supported: true, ensured: false, added: false, alreadyPresent: false, serverName: safeServerName, botId: resolvedBotId, reason: classified.reason, message: classified.message };
      }
      toolNames = extractOrcaBotToolNames(parsed);
    } catch (error) {
      const err = /** @type {any} */ (error);
      const parsed = tryParseOrcaJson(err?.stdout) ?? tryParseOrcaJson(err?.stderr);
      const classified = classifyOrcaBotError(error, parsed);
      return { ok: false, supported: true, ensured: false, added: false, alreadyPresent: false, serverName: safeServerName, botId: resolvedBotId, reason: classified.reason, message: classified.message };
    }

    if (toolNames.some(name => matchesMcpServerName(name, safeServerName))) {
      return { ok: true, supported: true, ensured: true, added: false, alreadyPresent: true, serverName: safeServerName, botId: resolvedBotId };
    }

    const command = typeof mcpCommand === 'string' ? mcpCommand.trim() : '';
    if (!command) {
      return { ok: true, supported: true, ensured: false, added: false, alreadyPresent: false, serverName: safeServerName, botId: resolvedBotId, reason: 'mcp_command_missing', message: '未提供画布 MCP 启动命令，暂未自动挂载工具' };
    }

    const addArgs = ['bot', 'tools', 'add', command, '--name', safeServerName, ...(selector ? ['--bot', selector] : []), '--json', ...envArgs];
    try {
      const { stdout } = await cli.runExec(addArgs, { timeout: timeoutMs });
      const parsed = tryParseOrcaJson(stdout);
      if (parsed && parsed.ok === false) {
        const classified = classifyOrcaBotError(new Error(parsed.error?.message ?? parsed.message ?? 'Orca bot tools add failed'), parsed);
        return { ok: false, supported: true, ensured: false, added: false, alreadyPresent: false, serverName: safeServerName, botId: resolvedBotId, reason: classified.reason, message: classified.message };
      }
      return { ok: true, supported: true, ensured: true, added: true, alreadyPresent: false, serverName: safeServerName, botId: resolvedBotId };
    } catch (error) {
      const err = /** @type {any} */ (error);
      const parsed = tryParseOrcaJson(err?.stdout) ?? tryParseOrcaJson(err?.stderr);
      const classified = classifyOrcaBotError(error, parsed);
      return { ok: false, supported: true, ensured: false, added: false, alreadyPresent: false, serverName: safeServerName, botId: resolvedBotId, reason: classified.reason, message: classified.message };
    }
  }

  /**
   * 验收通过后通知目标总管在后台合入子工作区并清理临时预览；
   * 如遇无法自动消解的代码冲突，回退由 `miyoo_ask_user` 拍板选项卡决定。
   */
  /** @param {Record<string, any>} [opts] */
  async function notifyAcceptance({
    bot = null, botId = null, targetAddress = null,
    /** @type {any} */ projectId = null, /** @type {any} */ boardId = null,
    /** @type {any} */ previewId = null, /** @type {any} */ isolatedWorktree = null,
    itemIds = [], fallbackConflictAction = 'ask_user', environment = null,
  } = {}) {
    const resolvedBotId = typeof (bot?.botId ?? bot?.id ?? botId) === 'string'
      ? String(bot?.botId ?? bot?.id ?? botId).trim()
      : null;
    const resolvedTarget = (typeof (bot?.targetAddress ?? targetAddress) === 'string' && String(bot?.targetAddress ?? targetAddress).trim())
      ? String(bot?.targetAddress ?? targetAddress).trim()
      : (resolvedBotId ? `bot:${resolvedBotId}` : '');
    if (!resolvedTarget) {
      return { ok: false, supported: true, notified: false, conflict: false, fallbackAction: fallbackConflictAction, reason: 'invalid_bot_target', message: '缺少目标总管地址，无法通知合入' };
    }
    const safeWorktree = typeof isolatedWorktree === 'string' && isolatedWorktree.trim()
      ? scrubBotTextPaths(isolatedWorktree.trim()).slice(0, 80)
      : null;
    const targetDesc = [
      previewId ? `预览 ${previewId}` : null,
      safeWorktree ? `子工作区 ${safeWorktree}` : null,
      boardId ? `画板 ${boardId}` : null,
      Array.isArray(itemIds) && itemIds.length ? `条目 ${itemIds.length} 项` : null,
    ].filter(Boolean).join('、') || (projectId ? `项目 ${projectId}` : '本次改动');
    const bodyText = [
      `用户在画板已点击「已验证」，请将「${targetDesc}」对应的子工作区改动合回主工作区并清理临时预览与短分支。`,
      fallbackConflictAction === 'ask_user'
        ? '若合并过程中出现无法自动消解的代码冲突，请勿强行覆盖或向画板前端透出原始冲突文本，改用 miyoo_ask_user 提交简洁中文选项请用户拍板。'
        : '若合并过程中出现冲突，请保留现场并回报原因。',
    ].join('\n');
    const sent = await sendToBot({
      botId: resolvedBotId,
      targetAddress: resolvedTarget,
      subject: '画板验收通过：合入并清理临时预览',
      text: bodyText,
      type: 'handoff',
      mode: 'enqueue',
      environment,
    });
    const rawMsg = !sent.ok ? String(sent.message ?? '') : '';
    const conflict = !sent.ok && (sent.reason === 'merge_conflict' || isMergeConflictText(rawMsg));
    if (sent?.ok) {
      return {
        ok: true,
        supported: true,
        notified: true,
        conflict: false,
        fallbackAction: null,
        requestId: sent.requestId ?? null,
        targetAddress: sent.targetAddress ?? resolvedTarget,
      };
    }
    return {
      ok: false,
      supported: true,
      notified: false,
      conflict,
      requiresUserDecision: conflict,
      fallbackAction: conflict ? fallbackConflictAction : null,
      reason: conflict ? 'merge_conflict' : (sent?.reason ?? 'notify_failed'),
      message: conflict
        ? '子工作区合入时存在代码冲突，已转交画板拍板选项卡处理'
        : (sent?.message ?? '通知总管合入失败'),
    };
  }

  /** @param {{ bot?: any, projectName?: any, previewId?: any }} [opts] */
  function buildCoordinatorHint({ bot = null, projectName = null, previewId = null } = {}) {
    const label = sanitizeDisplayName(bot?.name ?? bot?.botId ?? bot?.id ?? '', 40) || '总管';
    const scope = sanitizeDisplayName(projectName ?? '', 40);
    const previewPart = typeof previewId === 'string' && previewId.trim()
      ? `（当前预览标识：${previewId.trim().slice(0, 64)}）`
      : '';
    return `【Orca 宿主执行指引】由常驻总管「${label}」统筹${scope ? `「${scope}」` : ''}：默认在当前项目主工作区顺改；仅明确需要跨分支并行隔离时才创建子工作区并显式绑定画板 previewId${previewPart}；若派独立 Worker 并行处理，请将批次号 batchId 透传给 Worker 直接调 miyoo_ack_changes / miyoo_report_changes 接单交单；勿修改用户 SOUL.md，改完简洁汇报改动摘要等待用户点击「已验证」。`;
  }

  return {
    listBots,
    getBotAvatar,
    resolveBotProjectChatSession,
    resolveBotHomeChatSession,
    sendToBot,
    ensureBotTools,
    notifyAcceptance,
    buildCoordinatorHint,
  };
}
