// @ts-check
import { createHash, randomUUID } from 'node:crypto';
import { disposeQuietly } from '@miyoo/schema/errors';
import { replaceSessionInRegistry } from '../agents-host/agent-sessions.mjs';
import { normalizeOrcaSessionId } from '../agents-host/orca-workspace.mjs';
import { isPlainObject as isObject } from '../kernel/runtime-utils.mjs';
import {
  compactLedgerThreadTurns,
  getLedgerThreadTurn,
  listLedgerThreadTurns,
  mutateLedgerThreadTurn,
} from './sqlite-ledger.mjs';

export const THREADS_DIRNAME = 'threads';
export const THREADS_INDEX_FILENAME = 'index.json';
export const MAX_STORED_THREAD_TURNS = 300;
export const MAX_RESUME_CAPSULE_CHARS = 3000; // <= ~1,000 tokens
const SAFE_TURN_ID_RE = /^[a-zA-Z0-9._:-]{1,96}$/;

/** @param {string | undefined | null} batchId */
export function allocateBatchTurnId(batchId) {
  return `turn_${String(batchId || 'batch').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40)}_${randomUUID().slice(0, 6)}`;
}

const TECH_SCENE_SLUG_RE = /^(?:page|board|scene)-[a-z0-9._-]+$/i;

/** @param {unknown} value @param {string | null} [sceneId] */
function isTechnicalSceneSlug(value, sceneId = null) {
  const trimmed = String(value ?? '').trim();
  if (!trimmed) return true;
  if (sceneId && trimmed === sceneId) return true;
  return TECH_SCENE_SLUG_RE.test(trimmed);
}

/** @param {{ projectDir?: any, profileDir?: any, projectId?: any, batch?: any, routing?: any, now?: any }} params */
export async function persistInitialRunningTurn({ projectDir, profileDir, projectId, batch, routing, now }) {
  if (!profileDir || !batch?.turnId) return null;
  const frozen = Array.isArray(batch.frozenItems) ? batch.frozenItems : [];
  const distinctScenes = new Set(frozen.map(/** @param {any} fi */ fi => fi?.sceneId).filter(Boolean));
  const multiScene = distinctScenes.size > 1;
  const lines = frozen
    .map(/** @param {any} fi */ fi => {
      if (!fi || typeof fi !== 'object') return '';
      const text = String(fi.text || fi.note || fi.comment || fi.title || fi.summary || fi.label || fi.selector || '').trim();
      if (!text) return '';
      const sceneTitle = typeof fi.sceneTitle === 'string' ? fi.sceneTitle.trim() : '';
      if (multiScene && sceneTitle && !isTechnicalSceneSlug(sceneTitle, fi.sceneId)) {
        return `[${sceneTitle}] ${text}`;
      }
      return text;
    })
    .filter(Boolean);
  const messages = lines.length ? [{ index: 0, id: null, role: 'user', kind: 'message', text: lines.join('\n').slice(0, 4000), ts: now }] : [];
  try {
    return await saveThreadTurn({
      projectDir,
      profileDir,
      projectId,
      turn: {
        turnId: batch.turnId,
        batchId: batch.batchId,
        sessionId: routing?.sessionId ?? null,
        agentId: batch.agentId ?? routing?.agentId ?? null,
        itemIds: frozen.map(/** @param {any} fi */ fi => fi?.id).filter(Boolean),
        anchorIds: frozen.map(/** @param {any} fi */ fi => fi?.anchorId).filter(Boolean),
        messages,
        replyExcerpt: '',
        status: 'running',
        source: routing?.connectionMode === 'orca-direct' ? 'orca-direct' : 'mcp',
        createdAt: batch.frozenAt ?? now,
      },
    });
  } catch {
    return null;
  }
}

/** @param {Record<string, any>} params */
export async function settleFailedTurnAndNotify({
  projectDir,
  profileDir,
  projectId,
  turnId,
  batchId,
  sessionId = null,
  agentId = null,
  sceneGroupId = null,
  itemIds = null,
  anchorIds = null,
  itemId = null,
  errorMessage = '通知未能发出，原修改单已保留',
  updatedAt = new Date().toISOString(),
  onObserverUpdate = null,
}) {
  if (!turnId) return;
  await disposeQuietly(() => saveThreadTurn({
    projectDir,
    profileDir,
    projectId,
    turn: {
      turnId,
      batchId,
      sessionId,
      agentId,
      ...(Array.isArray(itemIds) ? { itemIds } : {}),
      ...(Array.isArray(anchorIds) ? { anchorIds } : {}),
      status: 'failed',
      replyExcerpt: errorMessage,
    },
  }));
  try {
    onObserverUpdate?.({
      sceneGroupId,
      agentId,
      turnId,
      batchId,
      itemId: itemId ?? (Array.isArray(itemIds) ? itemIds[0] : null) ?? null,
      sessionId,
      text: errorMessage,
      status: 'failed',
      updatedAt,
    });
  } catch { /* ignore observer callback errors */ }
}

const RECOVERABLE_OFFLINE_REASONS = new Set([
  'offline',
  'agent_not_found',
  'session_not_found',
  'fenced',
  'not_found',
  'closed',
  'session_closed',
  'target_not_found',
]);

/** @param {unknown} value @param {number} [maxLen] */
/** @param {unknown} value @param {number} [maxLen] */
function cleanInlineText(value, maxLen = 2000) {
  const cleaned = String(value ?? '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

/** @param {unknown} value @param {number} [maxLen] */
export function cleanMultilineMarkdown(value, maxLen = 16000) {
  const cleaned = String(value ?? '').replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, '').replace(/\n{3,}/g, '\n\n').trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

/** @param {any} entry */
function extractEntryText(entry) {
  if (!entry) return '';
  if (typeof entry === 'string') return entry.trim();
  if (!isObject(entry)) return '';
  for (const key of ['text', 'content', 'message', 'body']) {
    const val = entry[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
    if (Array.isArray(val)) {
      const parts = val
        .map(part => (typeof part === 'string' ? part : (isObject(part) && part.type === 'text' ? part.text : '')))
        .filter(Boolean);
      if (parts.length) return parts.join('\n').trim();
    }
  }
  return '';
}

/** @param {string} role @param {string} kind @param {string} text */
function fingerprintEntry(role, kind, text) {
  return createHash('sha256').update(`${role}\0${kind}\0${text}`).digest('hex').slice(0, 16);
}

/**
 * 将 `orca agent read --json` 原始载荷归一化为有序消息序列，供游标记录与增量切片归因。
 * @param {any} payload
 */
export function extractSessionMessages(payload) {
  if (!isObject(payload)) return [];
  const root = isObject(payload.result) ? payload.result : payload;
  const rawEntries = Array.isArray(root.entries)
    ? root.entries
    : (Array.isArray(root.messages) ? root.messages : []);

  const messages = [];
  for (let i = 0; i < rawEntries.length; i += 1) {
    const entry = rawEntries[i];
    if (!entry) continue;
    const role = isObject(entry) ? String(entry.role ?? '').trim().toLowerCase() : '';
    const kind = isObject(entry) ? String(entry.kind ?? entry.type ?? '').trim().toLowerCase() : 'message';
    const text = extractEntryText(entry);
    const id = isObject(entry) && (typeof entry.id === 'string' || typeof entry.id === 'number')
      ? String(entry.id).trim()
      : (isObject(entry) && typeof entry.messageId === 'string' ? entry.messageId.trim() : null);
    const ts = isObject(entry) && typeof entry.ts === 'string'
      ? entry.ts
      : (isObject(entry) && typeof entry.createdAt === 'string' ? entry.createdAt : null);
    messages.push({
      index: i,
      id: id || null,
      role: role || (kind === 'user' ? 'user' : 'assistant'),
      kind: kind || 'message',
      text,
      fingerprint: fingerprintEntry(role, kind, text),
      ...(ts ? { ts } : {}),
    });
  }
  return messages;
}

/**
 * 计算消息序列尾部的单调游标（在 `orca agent send` 前快照为 `cursorBefore`）。
 * @param {any[]} [messages]
 */
export function computeMessageCursor(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  const last = list.length ? list[list.length - 1] : null;
  return {
    count: list.length,
    lastId: last?.id ?? null,
    lastFingerprint: last?.fingerprint ?? null,
    capturedAt: new Date().toISOString(),
  };
}

/**
 * 检查游标锚点是否在当前消息窗口内命中（供上层决定是否扩窗重读）。
 * @param {any[]} [messages]
 * @param {any} [cursorBefore]
 */
export function hasCursorAnchorMatch(messages = [], cursorBefore = null) {
  const list = Array.isArray(messages) ? messages : [];
  if (!cursorBefore || typeof cursorBefore !== 'object') return true;
  if (!cursorBefore.lastId && !cursorBefore.lastFingerprint) {
    return Number.isInteger(cursorBefore.count) && cursorBefore.count <= list.length;
  }
  if (cursorBefore.lastId && list.some(item => item?.id && item.id === cursorBefore.lastId)) {
    return true;
  }
  if (cursorBefore.lastFingerprint && list.some(item => item?.fingerprint === cursorBefore.lastFingerprint)) {
    return true;
  }
  return false;
}

/**
 * 仅截取 `(cursorBefore .. latest]` 增量消息切片，确保单会话连发 A/B/C 多钉零串台。
 * @param {any[]} [messages]
 * @param {any} [cursorBefore]
 */
export function sliceIncrementalMessages(messages = [], cursorBefore = null) {
  const list = Array.isArray(messages) ? messages : [];
  if (!list.length) return [];
  if (!cursorBefore || typeof cursorBefore !== 'object') return list.slice();

  if (cursorBefore.lastId) {
    const idx = list.findIndex(item => item.id && item.id === cursorBefore.lastId);
    if (idx >= 0) return list.slice(idx + 1);
  }
  if (!cursorBefore.lastId && Number.isInteger(cursorBefore.count) && cursorBefore.count >= 0 && cursorBefore.count <= list.length) {
    if (cursorBefore.count === 0) return list.slice();
    const boundary = list[cursorBefore.count - 1];
    if (!cursorBefore.lastFingerprint || !boundary || boundary.fingerprint === cursorBefore.lastFingerprint) {
      return list.slice(cursorBefore.count);
    }
  }
  if (cursorBefore.lastFingerprint) {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i].fingerprint === cursorBefore.lastFingerprint) {
        return list.slice(i + 1);
      }
    }
  }
  if (cursorBefore.lastId || cursorBefore.lastFingerprint) {
    return list.slice();
  }
  return list.slice(Math.min(list.length, Math.max(0, Number(cursorBefore.count) || 0)));
}

const NOISE_KINDS = new Set(['tool', 'tool_call', 'tool_use', 'tool_result', 'system', 'thinking', 'reasoning', 'status']);

/** @param {any[]} deltaMessages @param {(v: unknown, m: number) => string} cleaner @param {number} maxLen */
function findLastAssistantReply(deltaMessages, cleaner, maxLen) {
  const list = Array.isArray(deltaMessages) ? deltaMessages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const msg = list[i];
    if (!msg || NOISE_KINDS.has(msg.kind) || (msg.role && msg.role !== 'assistant')) continue;
    const text = cleaner(msg.text, maxLen);
    if (text) return text;
  }
  return '';
}

/** @param {any[]} [deltaMessages] @param {number} [maxLen] */
export function extractTurnReplyExcerpt(deltaMessages = [], maxLen = 400) {
  return findLastAssistantReply(deltaMessages, cleanInlineText, maxLen);
}

/** @param {any[]} [deltaMessages] @param {number} [maxLen] */
export function extractTurnReplyMarkdown(deltaMessages = [], maxLen = 16000) {
  return findLastAssistantReply(deltaMessages, cleanMultilineMarkdown, maxLen);
}

/**
 * 单事务合并写入会话轮次切片至 `node:sqlite` WAL 运行库，内置终态单调守卫与容量修剪
 * @param {{ projectDir?: any, profileDir?: any, projectId?: any, turn: any, maxTurns?: number }} params
 */
export async function saveThreadTurn({ projectDir, profileDir, projectId = null, turn, maxTurns = MAX_STORED_THREAD_TURNS }) {
  if (!profileDir || !isObject(turn)) return null;
  const turnId = typeof turn.turnId === 'string' && SAFE_TURN_ID_RE.test(turn.turnId)
    ? turn.turnId
    : `turn_${randomUUID().slice(0, 12)}`;

  const now = new Date().toISOString();
  return mutateLedgerThreadTurn({
    projectDir,
    profileDir,
    turnId,
    incomingStatus: turn.status,
    maxTurns: Math.max(1, Number(maxTurns) || MAX_STORED_THREAD_TURNS),
    buildPayload: existingPayload => ({
      turnId,
      projectId: projectId ?? turn.projectId ?? existingPayload?.projectId ?? null,
      batchId: turn.batchId ?? existingPayload?.batchId ?? null,
      sessionId: normalizeOrcaSessionId(turn.sessionId) ?? turn.sessionId ?? existingPayload?.sessionId ?? null,
      agentId: turn.agentId ?? existingPayload?.agentId ?? null,
      itemIds: Array.isArray(turn.itemIds)
        ? [...new Set(turn.itemIds.filter(Boolean))]
        : (Array.isArray(existingPayload?.itemIds) ? existingPayload.itemIds : []),
      anchorIds: Array.isArray(turn.anchorIds)
        ? [...new Set(turn.anchorIds.filter(Boolean))]
        : (Array.isArray(existingPayload?.anchorIds) ? existingPayload.anchorIds : []),
      cursorBefore: turn.cursorBefore !== undefined ? turn.cursorBefore : (existingPayload?.cursorBefore ?? null),
      cursorAfter: turn.cursorAfter !== undefined ? turn.cursorAfter : (existingPayload?.cursorAfter ?? null),
      messages: Array.isArray(turn.messages)
        ? turn.messages.slice(-100).map((/** @type {any} */ msg) => (
          isObject(msg) && typeof msg.text === 'string'
            ? { ...msg, text: cleanMultilineMarkdown(msg.text, 16000) }
            : msg
        ))
        : (Array.isArray(existingPayload?.messages) ? existingPayload.messages : []),
      replyExcerpt: cleanInlineText(turn.replyExcerpt ?? existingPayload?.replyExcerpt ?? '', 600),
      status: turn.status ?? existingPayload?.status ?? 'replied',
      source: turn.source ?? existingPayload?.source ?? 'cursor-slice',
      ...(turn.systemNotice
        ? { systemNotice: cleanInlineText(turn.systemNotice, 240) }
        : (existingPayload?.systemNotice ? { systemNotice: existingPayload.systemNotice } : {})),
      createdAt: turn.createdAt ?? existingPayload?.createdAt ?? now,
      updatedAt: now,
    }),
  });
}

/** @param {{ projectDir?: any, profileDir?: any, turnId: string }} params */
export async function readThreadTurn({ projectDir, profileDir, turnId }) {
  if (!profileDir || typeof turnId !== 'string' || !SAFE_TURN_ID_RE.test(turnId) || turnId === 'index') return null;
  return getLedgerThreadTurn({ projectDir, profileDir, turnId });
}

/**
 * @param {{ projectDir?: any, profileDir?: any, sessionId?: string | null, agentId?: string | null, sessionIds?: Iterable<string> | null, anchorId?: string | null, itemId?: string | null, limit?: number }} [params]
 */
export async function listThreadTurns({
  projectDir,
  profileDir,
  sessionId = null,
  agentId = null,
  sessionIds = null,
  anchorId = null,
  itemId = null,
  limit = 50,
} = {}) {
  if (!profileDir) return [];
  const normSid = sessionId ? (normalizeOrcaSessionId(sessionId) ?? sessionId) : null;
  const cleanAgentId = typeof agentId === 'string' && agentId.trim() ? agentId.trim() : null;
  /** @type {Set<string>} */
  const allowedSessionIds = new Set();
  if (Array.isArray(sessionIds) || sessionIds instanceof Set) {
    for (const rawSid of sessionIds) {
      const normalized = normalizeOrcaSessionId(rawSid) ?? (typeof rawSid === 'string' && rawSid.trim() ? rawSid.trim() : null);
      if (normalized) allowedSessionIds.add(normalized);
    }
  }
  return listLedgerThreadTurns({
    projectDir,
    profileDir,
    normSessionId: normSid,
    cleanAgentId,
    allowedSessionIds,
    anchorId,
    itemId,
    limit,
  });
}

/** @param {{ projectDir?: any, profileDir?: any, maxTurns?: number }} [params] */
export async function compactOldTurns({ projectDir, profileDir, maxTurns = MAX_STORED_THREAD_TURNS } = {}) {
  if (!profileDir) return { kept: 0, evicted: 0, evictedTurnIds: [] };
  return compactLedgerThreadTurns({ projectDir, profileDir, maxTurns });
}

/**
 * 构建 `<= 1,000 tokens`（上限 3,000 字符）精简续接胶囊，供 Orca 关标签页后后台静默续跑注入。
 * @param {{ session?: any, recentTurns?: any[], pendingItems?: any[], maxChars?: number }} [params]
 */
export function buildResumeCapsule({
  session = null,
  recentTurns = [],
  pendingItems = [],
  maxChars = MAX_RESUME_CAPSULE_CHARS,
} = {}) {
  const lines = [
    '[MiYoo 会话续接胶囊 — 原 Orca 会话已离线，系统已在后台无缝续起新会话]',
  ];
  if (session?.label) lines.push(`原会话主题：${cleanInlineText(session.label, 80)}`);
  const recent = Array.isArray(recentTurns) ? recentTurns.slice(-3) : [];
  if (recent.length) {
    lines.push('最近完成轮次摘要：');
    for (const t of recent) {
      const excerpt = cleanInlineText(t.replyExcerpt || t.systemNotice || '', 260);
      if (excerpt) lines.push(`- ${excerpt}`);
    }
  }
  if (Array.isArray(pendingItems) && pendingItems.length) {
    lines.push(`当前待处理项（${pendingItems.length} 项）：`);
    for (const item of pendingItems.slice(0, 5)) {
      const desc = cleanInlineText(item.text || item.note || item.label || item.selector || item.id, 180);
      if (desc) lines.push(`- [${item.sceneId || 'board'}] ${desc}`);
    }
  }
  const joined = lines.join('\n');
  const ceiling = Math.max(400, Math.min(MAX_RESUME_CAPSULE_CHARS, Number(maxChars) || MAX_RESUME_CAPSULE_CHARS));
  return joined.length > ceiling ? `${joined.slice(0, ceiling - 1)}…` : joined;
}

/** @param {any} result */
export function isRecoverableSessionOfflineError(result) {
  if (!result || result.ok) return false;
  const reason = String(result.reason ?? result.state ?? result.code ?? '').trim().toLowerCase();
  if (RECOVERABLE_OFFLINE_REASONS.has(reason)) return true;
  const msg = String(result.message ?? result.error ?? '').toLowerCase();
  return /\b(?:offline|agent_not_found|session_not_found|not_found|fenced|session\s+closed)\b/.test(msg);
}

/**
 * Orca 关标签页后台无感续跑（两步式，绝不伪造 `resume_*` requestId）：
/**
 * 1. `launchSession({ ..., prompt: undefined, focus: false })` 仅静默建空会话并立刻刷新广播新绑定；
 * 2. 用新 `sessionId` 走标准 `adapter.sendToTarget(nextRouting, { text: combinedPrompt })` 获取真实 `requestId`。
 * @param {Record<string, any>} [params]
 */
export async function silentResumeOrcaSession({
  adapter,
  projectDir,
  profileDir,
  projectId,
  oldSession,
  routing = null,
  recentTurns = [],
  pendingItems = [],
  promptText = '',
  environment = null,
  onSessionReplaced = null,
} = {}) {
  if (!adapter || typeof adapter.launchSession !== 'function' || !oldSession?.sessionId) {
    return { ok: false, reason: 'launch_unavailable' };
  }
  const capsule = buildResumeCapsule({ session: oldSession, recentTurns, pendingItems });
  const combinedPrompt = promptText ? `${capsule}\n\n${promptText}` : capsule;

  const launchRes = await adapter.launchSession({
    agent: oldSession.provider || 'claude',
    model: oldSession.model || undefined,
    effort: oldSession.effort || undefined,
    worktree: oldSession.worktree || undefined,
    cwd: oldSession.worktree || projectDir,
    title: oldSession.label || undefined,
    prompt: undefined,
    environment,
    focus: false,
  });

  if (!launchRes?.ok || !launchRes.sessionId) {
    return {
      ok: false,
      reason: launchRes?.reason || 'silent_resume_failed',
      message: launchRes?.message || '后台续跑会话启动失败',
    };
  }

  const newSessionId = normalizeOrcaSessionId(launchRes.sessionId) ?? launchRes.sessionId;
  /** @type {any} */
  let updatedDoc = null;
  try {
    updatedDoc = await replaceSessionInRegistry({
      projectDir,
      profileDir,
      projectId,
      oldSessionId: oldSession.sessionId,
      newSession: {
        sessionId: newSessionId,
        agentId: launchRes.agentId || undefined,
        provider: oldSession.provider,
        model: oldSession.model,
        effort: oldSession.effort,
        worktree: oldSession.worktree,
        label: oldSession.label,
        origin: oldSession.origin || 'canvas',
      },
    });
  } catch {
    updatedDoc = null;
  }

  const newRecord = updatedDoc?.sessions?.[newSessionId] ?? {
    sessionId: newSessionId,
    agentId: launchRes.agentId ?? null,
  };

  await disposeQuietly(() => saveThreadTurn({
    projectDir,
    profileDir,
    projectId,
    turn: {
      turnId: `resume_${randomUUID().slice(0, 10)}`,
      sessionId: newSessionId,
      agentId: newRecord.agentId ?? null,
      status: 'system',
      source: 'silent-resume',
      systemNotice: '原 Orca 会话已关闭，已按原配置在后台自动续接新会话并注入上下文胶囊',
      replyExcerpt: '',
      messages: [],
    },
  }));

  try {
    await onSessionReplaced?.({ oldSessionId: oldSession.sessionId, newSession: newRecord, doc: updatedDoc });
  } catch { /* ignore callback errors */ }

  const nextRouting = {
    ...(isObject(routing) ? routing : {}),
    host: routing?.host || 'orca',
    targetType: routing?.targetType || 'session',
    sessionId: newSessionId,
    targetAddress: newSessionId,
    agentId: newRecord.agentId || routing?.agentId || null,
    environment: environment ?? routing?.environment ?? null,
    connectionMode: routing?.connectionMode || 'orca-direct',
  };

  let realRequestId = null;
  if (typeof adapter.sendToTarget === 'function') {
    let sendRes;
    try {
      sendRes = await adapter.sendToTarget(nextRouting, { text: combinedPrompt, retryRequestId: null });
    } catch (error) {
      return {
        ok: false,
        reason: 'silent_resume_send_exception',
        message: /** @type {any} */ (error)?.message || '后台续跑新会话发送指令异常',
        sessionId: newSessionId,
        agentId: newRecord.agentId ?? null,
        doc: updatedDoc,
      };
    }
    if (!sendRes?.ok || !sendRes.requestId) {
      return {
        ok: false,
        reason: sendRes?.reason || 'silent_resume_send_failed',
        message: sendRes?.message || '后台续跑新会话未返回有效 requestId',
        sessionId: newSessionId,
        agentId: newRecord.agentId ?? null,
        doc: updatedDoc,
      };
    }
    realRequestId = sendRes.requestId;
  } else if (typeof launchRes.requestId === 'string' && launchRes.requestId.trim()) {
    realRequestId = launchRes.requestId.trim();
  }

  return {
    ok: true,
    sessionId: newSessionId,
    agentId: newRecord.agentId ?? null,
    requestId: realRequestId,
    routing: nextRouting,
    capsule,
    doc: updatedDoc,
  };
}
