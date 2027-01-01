// @ts-check
import { lstat, mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { sanitizeDisplayName } from '@miyoo/schema/presence';
import { expectedOrcaAgentId, isPlainObject as isObject, resolveBoardGroupId } from '@miyoo/schema/runtime-primitives';
import { patch, read, SCHEMA_VERSION, StoreError, write } from '../storage/schema-backup.mjs';
import { validateBotSelection } from './host-bots.mjs';
import { ORCA_SESSION_ID_RE, sanitizeSessionTitle } from './host-wakeup-bindings.mjs';
import { createSessionViewHelpers } from './agent-sessions-view.mjs';
import { normalizeOrcaSessionId } from './orca-workspace.mjs';
import { within } from '../kernel/project-location.mjs';

export { resolveBoardGroupId };

export const AGENT_SESSIONS_FILENAME = 'agent-sessions.json';
export const UNGROUPED_GROUP_KEY = ':ungrouped';
export const VALID_ORIGINS = new Set(['canvas', 'linked', 'mcp']);
export const LONG_CONVERSATION_TURN_THRESHOLD = 20;
export const LONG_CONVERSATION_TOKEN_THRESHOLD = 60_000;
const GROUP_ID_PATTERN = /^[a-z][a-z0-9_-]{1,63}$/;
const MAX_PATCH_ATTEMPTS = 24;

export function normalizeGroupKey(/** @type {unknown} */ groupId) {
  if (groupId === null || groupId === undefined || groupId === '' || groupId === UNGROUPED_GROUP_KEY || groupId === 'null') {
    return UNGROUPED_GROUP_KEY;
  }
  if (typeof groupId !== 'string') return null;
  const trimmed = groupId.trim();
  if (!trimmed || trimmed === ':overview') return null;
  if (trimmed === UNGROUPED_GROUP_KEY) return UNGROUPED_GROUP_KEY;
  return GROUP_ID_PATTERN.test(trimmed) ? trimmed : null;
}

export function publicGroupId(/** @type {string} */ groupKey) {
  return groupKey === UNGROUPED_GROUP_KEY ? null : groupKey;
}

/** @param {any} projectId @returns {Record<string, any>} */
export function emptyAgentSessionsDoc(projectId) {
  return {
    schema: SCHEMA_VERSION,
    projectId: projectId ?? null,
    sessions: {},
    groups: {},
    protocolSent: {},
    selectedBot: null,
    sceneBots: {},
  };
}

function sanitizeOptionalString(/** @type {unknown} */ value, maxLen = 80) {
  if (typeof value !== 'string') return null;
  const cleaned = sanitizeDisplayName(value, maxLen);
  return cleaned || null;
}

function normalizeSessionEntry(/** @type {any} */ sessionId, /** @type {any} */ raw = {}, now = new Date().toISOString()) {
  const normalizedId = normalizeOrcaSessionId(sessionId);
  if (!normalizedId || !ORCA_SESSION_ID_RE.test(normalizedId)) return null;
  const agentId = typeof raw.agentId === 'string' && raw.agentId.trim()
    ? raw.agentId.trim()
    : expectedOrcaAgentId(normalizedId);
  const origin = VALID_ORIGINS.has(raw.origin) ? raw.origin : 'linked';
  return {
    sessionId: normalizedId,
    agentId,
    origin,
    provider: sanitizeOptionalString(raw.provider, 40),
    model: sanitizeOptionalString(raw.model, 80),
    effort: sanitizeOptionalString(raw.effort, 32),
    worktree: typeof raw.worktree === 'string' && raw.worktree.trim() ? raw.worktree.trim().slice(0, 200) : null,
    label: sanitizeSessionTitle(raw.label, 60) || null,
    protocolSent: Boolean(raw.protocolSent),
    turnCount: Number.isInteger(raw.turnCount) && raw.turnCount >= 0 ? raw.turnCount : 0,
    approxTokens: Number.isFinite(raw.approxTokens) && raw.approxTokens >= 0 ? Math.round(raw.approxTokens) : 0,
    createdAt: typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : now,
    lastActiveAt: typeof raw.lastActiveAt === 'string' && raw.lastActiveAt ? raw.lastActiveAt : now,
  };
}

function normalizeGroupSlot(/** @type {any} */ rawEntry, /** @type {Record<string, any>} */ sessions) {
  if (typeof rawEntry === 'string') {
    const sid = normalizeOrcaSessionId(rawEntry);
    return sid && sessions[sid] ? { activeSessionId: sid, sessionIds: [sid] } : null;
  }
  if (!isObject(rawEntry)) return null;
  const seen = new Set();
  const sessionIds = [];
  for (const rawSid of Array.isArray(rawEntry.sessionIds) ? rawEntry.sessionIds : []) {
    const sid = normalizeOrcaSessionId(rawSid);
    if (sid && sessions[sid] && !seen.has(sid)) {
      seen.add(sid);
      sessionIds.push(sid);
    }
  }
  const activeRaw = normalizeOrcaSessionId(rawEntry.activeSessionId);
  if (activeRaw && sessions[activeRaw] && !seen.has(activeRaw)) {
    seen.add(activeRaw);
    sessionIds.unshift(activeRaw);
  }
  if (!sessionIds.length) return null;
  const activeSessionId = (activeRaw && seen.has(activeRaw)) ? activeRaw : sessionIds[0];
  return { activeSessionId, sessionIds };
}

function slotHasSession(/** @type {any} */ slot, /** @type {string} */ sessionId) {
  if (!slot || !sessionId) return false;
  if (typeof slot === 'string') return normalizeOrcaSessionId(slot) === sessionId;
  return Array.isArray(slot.sessionIds) && slot.sessionIds.includes(sessionId);
}

function allBoundSessionIds(/** @type {any} */ groups) {
  const out = new Set();
  for (const slot of Object.values(groups ?? {})) {
    if (typeof slot === 'string') {
      const sid = normalizeOrcaSessionId(slot);
      if (sid) out.add(sid);
    } else if (isObject(slot)) {
      for (const sid of slot.sessionIds ?? []) {
        if (sid) out.add(sid);
      }
      if (slot.activeSessionId) out.add(slot.activeSessionId);
    }
  }
  return out;
}

function normalizeDoc(/** @type {any} */ raw, /** @type {any} */ projectId = null) {
  const doc = emptyAgentSessionsDoc(projectId ?? raw?.projectId ?? null);
  if (!isObject(raw)) return doc;
  if (isObject(raw.sessions)) {
    for (const [key, entry] of Object.entries(raw.sessions)) {
      if (!isObject(entry)) continue;
      const normalized = normalizeSessionEntry(entry.sessionId ?? key, entry);
      if (normalized) doc.sessions[normalized.sessionId] = normalized;
    }
  }
  if (isObject(raw.groups)) {
    for (const [rawKey, rawSlot] of Object.entries(raw.groups)) {
      const groupKey = normalizeGroupKey(rawKey);
      const slot = groupKey ? normalizeGroupSlot(rawSlot, doc.sessions) : null;
      if (groupKey && slot) {
        doc.groups[groupKey] = slot;
      }
    }
  }
  if (isObject(raw.protocolSent)) {
    for (const [rawKey, val] of Object.entries(raw.protocolSent)) {
      const sessionId = normalizeOrcaSessionId(rawKey);
      if (sessionId && val) doc.protocolSent[sessionId] = true;
    }
  }
  doc.selectedBot = validateBotSelection(raw.selectedBot);
  if (isObject(raw.sceneBots)) {
    for (const [key, val] of Object.entries(raw.sceneBots)) {
      const valid = validateBotSelection(val);
      if (valid && typeof key === 'string' && key.trim()) {
        doc.sceneBots[key.trim()] = valid;
      }
    }
  }
  return doc;
}

/** @param {string} projectDir @param {string | null | undefined} profileDir @param {{ createDir?: boolean }} [opts] */
async function ensureSafeAgentSessionsFile(projectDir, profileDir, { createDir = false } = {}) {
  if (!profileDir) return null;
  const projectReal = await realpath(projectDir);
  const parentDir = path.dirname(profileDir);
  const parentStat = await lstat(parentDir).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (parentStat?.isSymbolicLink()) {
    throw new Error('本机配置父目录禁止符号链接');
  }
  if (createDir) {
    await mkdir(profileDir, { recursive: true, mode: 0o700 });
  }
  const profileStat = await lstat(profileDir).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (!profileStat) return null;
  if (profileStat.isSymbolicLink() || !profileStat.isDirectory()) {
    throw new Error('本机配置目录必须是普通目录');
  }
  const profileReal = await realpath(profileDir);
  if (within(projectReal, profileReal)) {
    throw new Error('本机配置目录不得位于项目仓库内');
  }
  const file = path.join(profileReal, AGENT_SESSIONS_FILENAME);
  const fileStat = await lstat(file).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (fileStat && (fileStat.isSymbolicLink() || !fileStat.isFile())) {
    throw new Error('会话登记表文件必须是普通文件');
  }
  return file;
}

/** @param {{ projectDir?: string, profileDir?: string | null, projectId?: any }} [opts] */
export async function readAgentSessions({ projectDir = '', profileDir, projectId = null } = {}) {
  if (!profileDir) return emptyAgentSessionsDoc(projectId);
  const file = await ensureSafeAgentSessionsFile(projectDir, profileDir, { createDir: false });
  if (!file) return emptyAgentSessionsDoc(projectId);
  try {
    const { data } = await read(file);
    if (data?.projectId && projectId && data.projectId !== projectId) {
      throw new Error('会话登记表的 projectId 与当前项目不一致');
    }
    return normalizeDoc(data, projectId ?? data?.projectId ?? null);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'ENOENT') return emptyAgentSessionsDoc(projectId);
    throw error;
  }
}

/**
 * 复用 `@miyoo/schema` 文件锁与 ETag 乐观并发重试原子更新 `~/.miyoo/projects/<id>/agent-sessions.json`。
 */
/** @param {{ projectDir: string, profileDir?: string | null, projectId?: any, mutator: (doc: any) => any }} opts */
export async function mutateAgentSessions({ projectDir, profileDir, projectId, mutator }) {
  const file = await ensureSafeAgentSessionsFile(projectDir, profileDir, { createDir: true });
  if (!file) return null;

  for (let attempt = 0; attempt < MAX_PATCH_ATTEMPTS; attempt += 1) {
    let existing = null;
    try {
      existing = await read(file);
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error)?.code !== 'ENOENT') throw error;
    }
    try {
      if (!existing) {
        const fresh = emptyAgentSessionsDoc(projectId);
        const result = await mutator(fresh);
        if (result === false) return fresh;
        const written = await write(file, fresh, { expectedEtag: null });
        return normalizeDoc(written.data, projectId);
      }
      if (existing.data?.projectId && projectId && existing.data.projectId !== projectId) {
        throw new Error('会话登记表的 projectId 与当前项目不一致');
      }
      const written = await patch(file, async draft => {
        const normalized = normalizeDoc(draft, projectId);
        const result = await mutator(normalized);
        if (result === false) return draft;
        return normalized;
      }, { expectedEtag: existing.etag });
      return normalizeDoc(written.data, projectId);
    } catch (error) {
      if (
        error instanceof StoreError
        && (error.code === 'ETAG_CONFLICT' || error.code === 'LOCK_TIMEOUT')
        && attempt < MAX_PATCH_ATTEMPTS - 1
      ) {
        await delay(5 + Math.floor(Math.random() * 15));
        continue;
      }
      throw error;
    }
  }
  throw new Error('保存会话登记表冲突重试耗尽');
}

export function getGroupSessionSlot(/** @type {any} */ doc, /** @type {any} */ groupId) {
  if (!isObject(doc?.groups)) return null;
  const key = normalizeGroupKey(groupId);
  if (!key) return null;
  const rawSlot = doc.groups[key] ?? (key === UNGROUPED_GROUP_KEY ? doc.groups.null : null) ?? null;
  return normalizeGroupSlot(rawSlot, doc.sessions ?? {});
}

export function getGroupSessionIds(/** @type {any} */ doc, /** @type {any} */ groupId) {
  return getGroupSessionSlot(doc, groupId)?.sessionIds ?? [];
}

export function getGroupSessionId(/** @type {any} */ doc, /** @type {any} */ groupId) {
  return getGroupSessionSlot(doc, groupId)?.activeSessionId ?? null;
}

export function getSessionGroupIds(/** @type {any} */ doc, /** @type {any} */ sessionId) {
  const normalizedId = normalizeOrcaSessionId(sessionId);
  if (!normalizedId || !isObject(doc?.groups)) return [];
  const result = [];
  for (const [key, rawSlot] of Object.entries(doc.groups)) {
    if (slotHasSession(rawSlot, normalizedId)) {
      result.push(publicGroupId(key));
    }
  }
  return result;
}

export function isLongConversationSession(/** @type {any} */ session) {
  if (!isObject(session)) return false;
  return (session.turnCount ?? 0) >= LONG_CONVERSATION_TURN_THRESHOLD
    || (session.approxTokens ?? 0) >= LONG_CONVERSATION_TOKEN_THRESHOLD;
}

export function findSessionByAgentId(/** @type {any} */ doc, /** @type {any} */ agentId) {
  if (!isObject(doc?.sessions) || typeof agentId !== 'string' || !agentId.trim()) return null;
  for (const entry of Object.values(doc.sessions)) {
    if (entry?.agentId === agentId) return entry;
  }
  return null;
}

function mergeSessionRecord(/** @type {any} */ existing, /** @type {any} */ incoming, /** @type {string} */ now) {
  const sessionId = normalizeOrcaSessionId(incoming.sessionId);
  if (!sessionId) throw new Error('无效的 Orca sessionId');
  const nextOrigin = existing?.origin === 'canvas'
    ? 'canvas'
    : (VALID_ORIGINS.has(incoming.origin) ? incoming.origin : (existing?.origin ?? 'linked'));
  return {
    sessionId,
    agentId: incoming.agentId || existing?.agentId || expectedOrcaAgentId(sessionId),
    origin: nextOrigin,
    provider: sanitizeOptionalString(incoming.provider, 40) ?? existing?.provider ?? null,
    model: sanitizeOptionalString(incoming.model, 80) ?? existing?.model ?? null,
    effort: sanitizeOptionalString(incoming.effort, 32) ?? existing?.effort ?? null,
    worktree: (typeof incoming.worktree === 'string' && incoming.worktree.trim() ? incoming.worktree.trim().slice(0, 200) : null)
      ?? existing?.worktree ?? null,
    label: sanitizeSessionTitle(incoming.label, 60) ?? existing?.label ?? null,
    protocolSent: Boolean(incoming.protocolSent ?? existing?.protocolSent),
    turnCount: Number.isInteger(incoming.turnCount) ? incoming.turnCount : (existing?.turnCount ?? 0),
    approxTokens: Number.isFinite(incoming.approxTokens) ? Math.round(incoming.approxTokens) : (existing?.approxTokens ?? 0),
    createdAt: existing?.createdAt ?? now,
    lastActiveAt: now,
  };
}

/** @param {Record<string, any>} opts */
export async function upsertAgentSession({
  projectDir,
  profileDir,
  projectId,
  session,
  bindGroupId = undefined,
  bindMode = 'add',
  now = new Date().toISOString(),
}) {
  const sessionId = normalizeOrcaSessionId(session?.sessionId);
  if (!sessionId) throw new Error('无效的 Orca sessionId');
  return mutateAgentSessions({
    projectDir,
    profileDir,
    projectId,
    mutator: (/** @type {any} */ doc) => {
      doc.sessions[sessionId] = mergeSessionRecord(doc.sessions[sessionId], { ...session, sessionId }, now);
      if (bindGroupId !== undefined) {
        const key = normalizeGroupKey(bindGroupId);
        if (key) {
          const prevSlot = normalizeGroupSlot(doc.groups[key], doc.sessions);
          const nextIds = bindMode === 'replace'
            ? [sessionId]
            : Array.from(new Set([...(prevSlot?.sessionIds ?? []), sessionId]));
          doc.groups[key] = { activeSessionId: sessionId, sessionIds: nextIds };
        }
      }
    },
  });
}

/**
 * MCP 建场景自动绑定：仅在该分组尚无有效绑定时生效，绝不抢占已有绑定。
 */
/** @param {Record<string, any>} opts */
export async function autoBindSessionGroup({
  projectDir,
  profileDir,
  projectId,
  sessionId: rawSessionId,
  agentId = null,
  groupId,
  origin = 'mcp',
  provider = null,
  model = null,
  effort = null,
  label = null,
  now = new Date().toISOString(),
}) {
  const sessionId = normalizeOrcaSessionId(rawSessionId);
  const groupKey = normalizeGroupKey(groupId);
  if (!sessionId || !groupKey || groupKey === UNGROUPED_GROUP_KEY || !profileDir) return { bound: false, doc: null };
  let didBind = false;
  const doc = await mutateAgentSessions({
    projectDir,
    profileDir,
    projectId,
    mutator: (/** @type {any} */ current) => {
      const existingSlot = normalizeGroupSlot(current.groups[groupKey], current.sessions);
      if (existingSlot?.activeSessionId && current.sessions[existingSlot.activeSessionId]) {
        return false;
      }
      current.sessions[sessionId] = mergeSessionRecord(current.sessions[sessionId], {
        sessionId,
        agentId: agentId || expectedOrcaAgentId(sessionId),
        origin,
        provider,
        model,
        effort,
        label,
      }, now);
      current.groups[groupKey] = { activeSessionId: sessionId, sessionIds: [sessionId] };
      didBind = true;
    },
  });
  return { bound: didBind, doc };
}

/**
 * 显式改绑某场景（或未分组默认）到指定已登记会话；支持 `mode: 'replace' | 'add' | 'switch'`，或解绑单个分组（sessionId === null）。
 */
/** @param {Record<string, any>} opts */
export async function bindGroupSession({
  projectDir,
  profileDir,
  projectId,
  groupId,
  sessionId: rawSessionId = null,
  agentId = null,
  sessionMeta = null,
  mode = 'replace',
  now = new Date().toISOString(),
}) {
  const groupKey = normalizeGroupKey(groupId);
  if (!groupKey) throw new Error('无效的场景分组 ID');
  return mutateAgentSessions({
    projectDir,
    profileDir,
    projectId,
    mutator: (/** @type {any} */ doc) => {
      const prevSlot = normalizeGroupSlot(doc.groups[groupKey], doc.sessions);
      const prevIds = prevSlot?.sessionIds ?? [];
      if (rawSessionId === null && !agentId) {
        delete doc.groups[groupKey];
        const stillBound = allBoundSessionIds(doc.groups);
        for (const prevSid of prevIds) {
          if (doc.sessions[prevSid] && !stillBound.has(prevSid)) delete doc.sessions[prevSid];
        }
        return;
      }
      let targetSessionId = rawSessionId ? normalizeOrcaSessionId(rawSessionId) : null;
      if (!targetSessionId && agentId) {
        targetSessionId = findSessionByAgentId(doc, agentId)?.sessionId ?? null;
      }
      if (!targetSessionId) throw new Error('找不到要绑定的会话');
      if (sessionMeta) {
        doc.sessions[targetSessionId] = mergeSessionRecord(doc.sessions[targetSessionId], {
          ...sessionMeta,
          sessionId: targetSessionId,
          agentId: agentId || sessionMeta.agentId || expectedOrcaAgentId(targetSessionId),
        }, now);
      } else if (!doc.sessions[targetSessionId]) {
        throw new Error('目标会话尚未在画布登记');
      } else {
        doc.sessions[targetSessionId].lastActiveAt = now;
      }
      if (mode === 'add' || mode === 'switch') {
        const nextIds = Array.from(new Set([...prevIds, targetSessionId]));
        doc.groups[groupKey] = { activeSessionId: targetSessionId, sessionIds: nextIds };
      } else {
        doc.groups[groupKey] = { activeSessionId: targetSessionId, sessionIds: [targetSessionId] };
        const stillBound = allBoundSessionIds(doc.groups);
        for (const prevSid of prevIds) {
          if (prevSid !== targetSessionId && doc.sessions[prevSid] && !stillBound.has(prevSid)) {
            delete doc.sessions[prevSid];
          }
        }
      }
    },
  });
}

/** @param {Record<string, any>} opts */
export async function recordSessionTurn({
  projectDir,
  profileDir,
  projectId,
  sessionId: rawSessionId,
  addedTokens = 0,
  now = new Date().toISOString(),
}) {
  const sessionId = normalizeOrcaSessionId(rawSessionId);
  if (!sessionId || !profileDir) return null;
  return mutateAgentSessions({
    projectDir,
    profileDir,
    projectId,
    mutator: (/** @type {any} */ doc) => {
      const existing = doc.sessions[sessionId];
      if (!existing) return false;
      existing.turnCount = (existing.turnCount ?? 0) + 1;
      existing.approxTokens = (existing.approxTokens ?? 0) + Math.max(0, Math.round(addedTokens));
      existing.lastActiveAt = now;
    },
  });
}

/** @param {Record<string, any>} opts */
export async function replaceSessionInRegistry({
  projectDir,
  profileDir,
  projectId,
  oldSessionId: rawOldId,
  newSession,
  now = new Date().toISOString(),
}) {
  const oldSessionId = normalizeOrcaSessionId(rawOldId);
  const newSessionId = normalizeOrcaSessionId(newSession?.sessionId);
  if (!oldSessionId || !newSessionId || !profileDir) return null;
  return mutateAgentSessions({
    projectDir,
    profileDir,
    projectId,
    mutator: (/** @type {any} */ doc) => {
      const prev = doc.sessions[oldSessionId] ?? null;
      doc.sessions[newSessionId] = mergeSessionRecord(prev, {
        ...prev,
        ...newSession,
        sessionId: newSessionId,
        agentId: newSession.agentId || expectedOrcaAgentId(newSessionId),
        protocolSent: false,
      }, now);
      if (oldSessionId !== newSessionId) {
        delete doc.sessions[oldSessionId];
        delete doc.protocolSent?.[oldSessionId];
      }
      for (const [key, rawSlot] of Object.entries(doc.groups)) {
        const slot = normalizeGroupSlot(rawSlot, { ...doc.sessions, [oldSessionId]: prev ?? {} });
        if (!slot || !slot.sessionIds.includes(oldSessionId)) continue;
        const nextIds = Array.from(new Set(slot.sessionIds.map(id => (id === oldSessionId ? newSessionId : id))));
        doc.groups[key] = {
          activeSessionId: slot.activeSessionId === oldSessionId ? newSessionId : slot.activeSessionId,
          sessionIds: nextIds,
        };
      }
    },
  });
}

/**
 * 从画布解绑/移除会话：仅清理 `agent-sessions.json` 中的登记与分组绑定，绝不触碰 Orca 聊天。
 */
/** @param {Record<string, any>} opts */
export async function unlinkAgentSession({
  projectDir,
  profileDir,
  projectId,
  sessionId: rawSessionId = null,
  agentId = null,
}) {
  let removed = false;
  const doc = await mutateAgentSessions({
    projectDir,
    profileDir,
    projectId,
    mutator: (/** @type {any} */ current) => {
      let targetSessionId = rawSessionId ? normalizeOrcaSessionId(rawSessionId) : null;
      if (!targetSessionId && agentId) {
        targetSessionId = findSessionByAgentId(current, agentId)?.sessionId ?? null;
      }
      if (!targetSessionId || !current.sessions[targetSessionId]) {
        return false;
      }
      delete current.sessions[targetSessionId];
      for (const [key, rawSlot] of Object.entries(current.groups)) {
        if (!slotHasSession(rawSlot, targetSessionId)) continue;
        const slot = normalizeGroupSlot(rawSlot, { ...current.sessions, [targetSessionId]: {} });
        const remaining = (slot?.sessionIds ?? []).filter(id => id !== targetSessionId && current.sessions[id]);
        if (!remaining.length) {
          delete current.groups[key];
        } else {
          current.groups[key] = {
            activeSessionId: remaining.includes(/** @type {any} */ (slot).activeSessionId) ? /** @type {any} */ (slot).activeSessionId : remaining[0],
            sessionIds: remaining,
          };
        }
      }
      removed = true;
    },
  });
  return { removed, doc };
}

export function hasSessionProtocolSent(/** @type {any} */ doc, /** @type {any} */ rawSessionId) {
  const sessionId = normalizeOrcaSessionId(rawSessionId);
  if (!sessionId || !isObject(doc)) return false;
  return Boolean(doc.sessions?.[sessionId]?.protocolSent || doc.protocolSent?.[sessionId]);
}

/** @param {Record<string, any>} opts */
/** @param {Record<string, any>} opts */
export async function markSessionProtocolSent({
  projectDir,
  profileDir,
  projectId,
  sessionId: rawSessionId,
  now = new Date().toISOString(),
}) {
  const sessionId = normalizeOrcaSessionId(rawSessionId);
  if (!sessionId || !profileDir) return null;
  return mutateAgentSessions({
    projectDir,
    profileDir,
    projectId,
    mutator: (/** @type {any} */ doc) => {
      doc.protocolSent ??= {};
      const existing = doc.sessions[sessionId];
      if (doc.protocolSent[sessionId] && (!existing || existing.protocolSent)) {
        return false;
      }
      doc.protocolSent[sessionId] = true;
      if (existing) {
        existing.protocolSent = true;
        existing.lastActiveAt = now;
      }
    },
  });
}

/** @param {Record<string, any>} opts */
export async function clearSessionProtocolSent({
  projectDir,
  profileDir,
  projectId,
  sessionId: rawSessionId,
  now = new Date().toISOString(),
}) {
  const sessionId = normalizeOrcaSessionId(rawSessionId);
  if (!sessionId || !profileDir) return null;
  return mutateAgentSessions({
    projectDir,
    profileDir,
    projectId,
    mutator: (/** @type {any} */ doc) => {
      const existing = doc.sessions?.[sessionId];
      const hasTopFlag = Boolean(doc.protocolSent?.[sessionId]);
      const hasSessionFlag = Boolean(existing?.protocolSent);
      if (!hasTopFlag && !hasSessionFlag) return false;
      if (doc.protocolSent && Object.hasOwn(doc.protocolSent, sessionId)) {
        delete doc.protocolSent[sessionId];
      }
      if (existing) {
        existing.protocolSent = false;
        existing.lastActiveAt = now;
      }
    },
  });
}

/**
 * 清理 `agent-sessions.json` 中已删除分组的孤儿绑定及指向不存在会话的绑定。
 */
/** @param {Record<string, any>} opts */
export async function pruneOrphanGroupBindings({
  projectDir,
  profileDir,
  projectId,
  canvas,
}) {
  if (!profileDir || !isObject(canvas)) return { pruned: [], doc: null };
  const validGroupIds = new Set((canvas.groups ?? []).map((/** @type {any} */ item) => item?.id).filter(Boolean));
  /** @type {any[]} */
  const pruned = [];
  const doc = await mutateAgentSessions({
    projectDir,
    profileDir,
    projectId,
    mutator: (/** @type {any} */ current) => {
      let changed = false;
      const removedSessions = new Set();
      for (const [key, rawSlot] of Object.entries(current.groups)) {
        const missingGroup = key !== UNGROUPED_GROUP_KEY && !validGroupIds.has(key);
        const slot = normalizeGroupSlot(rawSlot, current.sessions);
        if (missingGroup || !slot) {
          delete current.groups[key];
          pruned.push(publicGroupId(key));
          for (const sid of slot?.sessionIds ?? []) {
            if (current.sessions[sid]) removedSessions.add(sid);
          }
          changed = true;
        } else if (
          typeof rawSlot === 'string'
          || rawSlot.activeSessionId !== slot.activeSessionId
          || (rawSlot.sessionIds?.length ?? 0) !== slot.sessionIds.length
        ) {
          current.groups[key] = slot;
          changed = true;
        }
      }
      if (removedSessions.size > 0) {
        const stillBound = allBoundSessionIds(current.groups);
        for (const sid of removedSessions) {
          if (!stillBound.has(sid)) {
            delete current.sessions[sid];
            changed = true;
          }
        }
      }
      return changed ? undefined : false;
    },
  });
  return { pruned, doc };
}

/** @param {any} doc @param {{ sceneId?: any, groupId?: any }} [opts] */
export function getBotSelection(doc, { sceneId = null, groupId = null } = {}) {
  if (!isObject(doc)) return null;
  const sceneBots = isObject(doc.sceneBots) ? doc.sceneBots : {};
  if (sceneId && typeof sceneId === 'string') {
    const byScene = validateBotSelection(sceneBots[sceneId.trim()]);
    if (byScene) return byScene;
  }
  if (groupId && typeof groupId === 'string' && groupId !== UNGROUPED_GROUP_KEY && groupId !== ':overview') {
    const byGroup = validateBotSelection(sceneBots[groupId.trim()]);
    if (byGroup) return byGroup;
  }
  return validateBotSelection(doc.selectedBot);
}

/** @param {Record<string, any>} [opts] */
export async function setBotSelection({
  projectDir,
  profileDir,
  projectId,
  selection = null,
  sceneId = null,
  groupId = null,
} = {}) {
  const validSelection = selection === null ? null : validateBotSelection(selection);
  if (selection !== null && !validSelection) {
    throw new Error('总管选择记录格式无效');
  }
  const slotKey = (typeof sceneId === 'string' && sceneId.trim())
    ? sceneId.trim()
    : (typeof groupId === 'string' && groupId.trim() && groupId !== UNGROUPED_GROUP_KEY && groupId !== ':overview'
      ? groupId.trim()
      : null);
  return mutateAgentSessions({
    projectDir,
    profileDir,
    projectId,
    mutator: (/** @type {any} */ doc) => {
      doc.sceneBots ??= {};
      if (!slotKey) {
        doc.selectedBot = validSelection;
      } else if (!validSelection) {
        delete doc.sceneBots[slotKey];
      } else {
        doc.sceneBots[slotKey] = validSelection;
      }
    },
  });
}

const sessionViews = createSessionViewHelpers({
  emptyAgentSessionsDoc,
  getSessionGroupIds,
  isLongConversationSession,
  normalizeGroupSlot,
});

export const { mergeAgentsWithSessions, summarizeGroupSessions } = sessionViews;
