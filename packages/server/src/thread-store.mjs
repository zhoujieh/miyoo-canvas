import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { withFileLock } from '@miyoo/schema';
import { replaceSessionInRegistry } from './agent-sessions.mjs';
import { normalizeOrcaSessionId } from './orca-workspace.mjs';
import { within } from './project-location.mjs';
import { isPlainObject as isObject } from './runtime-utils.mjs';

export const THREADS_DIRNAME = 'threads';
export const THREADS_INDEX_FILENAME = 'index.json';
export const MAX_STORED_THREAD_TURNS = 300;
export const MAX_RESUME_CAPSULE_CHARS = 3000; // <= ~1,000 tokens
const SAFE_TURN_ID_RE = /^[a-zA-Z0-9._:-]{1,96}$/;

export function allocateBatchTurnId(batchId) {
  return `turn_${String(batchId || 'batch').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40)}_${randomUUID().slice(0, 6)}`;
}

const TECH_SCENE_SLUG_RE = /^(?:page|board|scene)-[a-z0-9._-]+$/i;

function isTechnicalSceneSlug(value, sceneId = null) {
  const trimmed = String(value ?? '').trim();
  if (!trimmed) return true;
  if (sceneId && trimmed === sceneId) return true;
  return TECH_SCENE_SLUG_RE.test(trimmed);
}

export async function persistInitialRunningTurn({ projectDir, profileDir, projectId, batch, routing, now }) {
  if (!profileDir || !batch?.turnId) return null;
  const frozen = Array.isArray(batch.frozenItems) ? batch.frozenItems : [];
  const distinctScenes = new Set(frozen.map(fi => fi?.sceneId).filter(Boolean));
  const multiScene = distinctScenes.size > 1;
  const lines = frozen
    .map(fi => {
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
  return saveThreadTurn({
    projectDir,
    profileDir,
    projectId,
    turn: {
      turnId: batch.turnId,
      batchId: batch.batchId,
      sessionId: routing?.sessionId ?? null,
      agentId: batch.agentId ?? routing?.agentId ?? null,
      itemIds: frozen.map(fi => fi?.id).filter(Boolean),
      anchorIds: frozen.map(fi => fi?.anchorId).filter(Boolean),
      messages,
      replyExcerpt: '',
      status: 'running',
      source: routing?.connectionMode === 'orca-direct' ? 'orca-direct' : 'mcp',
      createdAt: batch.frozenAt ?? now,
    },
  }).catch(() => null);
}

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
  await saveThreadTurn({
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
  }).catch(() => {});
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
  } catch {}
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

function cleanInlineText(value, maxLen = 2000) {
  const cleaned = String(value ?? '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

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

function fingerprintEntry(role, kind, text) {
  return createHash('sha256').update(`${role}\0${kind}\0${text}`).digest('hex').slice(0, 16);
}

/**
 * 将 `orca agent read --json` 原始载荷归一化为有序消息序列，供游标记录与增量切片归因。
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
      role: role || (kind === 'user' ? 'user' : (kind === 'assistant' ? 'assistant' : 'assistant')),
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
 */
export function hasCursorAnchorMatch(messages = [], cursorBefore = null) {
  const list = Array.isArray(messages) ? messages : [];
  if (!cursorBefore || typeof cursorBefore !== 'object') return true;
  if (!cursorBefore.lastId && !cursorBefore.lastFingerprint) {
    return Number.isInteger(cursorBefore.count) && cursorBefore.count <= list.length;
  }
  if (cursorBefore.lastId) {
    if (list.some(item => item?.id && item.id === cursorBefore.lastId)) return true;
  }
  if (cursorBefore.lastFingerprint) {
    if (list.some(item => item?.fingerprint === cursorBefore.lastFingerprint)) return true;
  }
  return false;
}

/**
 * 仅截取 `(cursorBefore .. latest]` 增量消息切片，确保单会话连发 A/B/C 多钉零串台。
 * 当 `cursorBefore.lastId` / `lastFingerprint` 非空但在定长尾部窗口内未命中时，
 * 说明游标已滑出窗口，整个窗口均位于游标之后，返回完整窗口 `list.slice()`，严禁按 count 切出空数组。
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

/**
 * 仅从当前轮次增量切片 `(cursorBefore .. latest]` 中提取助手最终回复摘要。
 */
export function extractTurnReplyExcerpt(deltaMessages = [], maxLen = 400) {
  const list = Array.isArray(deltaMessages) ? deltaMessages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const msg = list[i];
    if (!msg || NOISE_KINDS.has(msg.kind)) continue;
    if (msg.role && msg.role !== 'assistant') continue;
    const text = cleanInlineText(msg.text, maxLen);
    if (text) return text;
  }
  return '';
}

async function resolveSafeThreadsDir(projectDir, profileDir, { create = false } = {}) {
  if (!profileDir) return null;
  const projectReal = projectDir ? await realpath(projectDir).catch(() => path.resolve(projectDir)) : null;
  const parentDir = path.dirname(profileDir);
  const parentStat = await lstat(parentDir).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (parentStat?.isSymbolicLink()) throw new Error('本机配置父目录禁止符号链接');

  if (create) await mkdir(profileDir, { recursive: true, mode: 0o700 });
  const profileStat = await lstat(profileDir).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (!profileStat) return null;
  if (profileStat.isSymbolicLink() || !profileStat.isDirectory()) throw new Error('本机配置目录必须是普通目录');
  const profileReal = await realpath(profileDir);
  if (projectReal && within(projectReal, profileReal)) {
    throw new Error('对话归档目录不得位于项目仓库内');
  }

  const threadsDir = path.join(profileReal, THREADS_DIRNAME);
  if (create) await mkdir(threadsDir, { recursive: true, mode: 0o700 });
  const dirStat = await lstat(threadsDir).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (!dirStat) return null;
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new Error('threads 目录必须是普通目录');
  const threadsReal = await realpath(threadsDir);
  if (!within(profileReal, threadsReal)) throw new Error('threads 目录越界');
  return threadsReal;
}

async function atomicWriteJson(file, data) {
  const tmpFile = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  const text = JSON.stringify(data, null, 2) + '\n';
  try {
    await writeFile(tmpFile, text, { mode: 0o600 });
    await rename(tmpFile, file);
  } catch (error) {
    await unlink(tmpFile).catch(() => {});
    throw error;
  }
}

function toIndexEntry(payload) {
  return {
    turnId: payload.turnId,
    batchId: payload.batchId ?? null,
    sessionId: payload.sessionId ?? null,
    agentId: payload.agentId ?? null,
    itemIds: Array.isArray(payload.itemIds) ? payload.itemIds : [],
    anchorIds: Array.isArray(payload.anchorIds) ? payload.anchorIds : [],
    status: payload.status ?? 'replied',
    createdAt: payload.createdAt ?? '',
    updatedAt: payload.updatedAt ?? payload.createdAt ?? '',
  };
}

async function readThreadIndexFile(dir) {
  const indexFile = path.join(dir, THREADS_INDEX_FILENAME);
  const st = await lstat(indexFile).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (!st || st.isSymbolicLink() || !st.isFile()) return null;
  try {
    const parsed = JSON.parse(await readFile(indexFile, 'utf8'));
    if (!isObject(parsed) || !Array.isArray(parsed.turns)) return null;
    return parsed.turns.filter(entry => isObject(entry) && typeof entry.turnId === 'string' && SAFE_TURN_ID_RE.test(entry.turnId));
  } catch {
    return null;
  }
}

async function rebuildThreadIndex(dir) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(err => (err.code === 'ENOENT' ? [] : Promise.reject(err)));
  const turns = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name === THREADS_INDEX_FILENAME) continue;
    const turnId = entry.name.slice(0, -5);
    if (!SAFE_TURN_ID_RE.test(turnId)) continue;
    const file = path.join(dir, entry.name);
    const st = await lstat(file).catch(() => null);
    if (!st || st.isSymbolicLink() || !st.isFile()) continue;
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8'));
      if (isObject(parsed)) {
        turns.push(toIndexEntry({ ...parsed, turnId: parsed.turnId || turnId }));
      }
    } catch { /* skip corrupt file */ }
  }
  turns.sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')));
  await atomicWriteJson(path.join(dir, THREADS_INDEX_FILENAME), {
    version: 1,
    updatedAt: new Date().toISOString(),
    turns,
  }).catch(() => {});
  return turns;
}

const indexWriteChains = new Map();
function runSerializedIndexUpdate(dir, task) {
  const indexFile = path.join(dir, THREADS_INDEX_FILENAME);
  const prev = indexWriteChains.get(dir) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(() => withFileLock(indexFile, task));
  const tracked = next.finally(() => {
    if (indexWriteChains.get(dir) === tracked) indexWriteChains.delete(dir);
  });
  indexWriteChains.set(dir, tracked);
  return next;
}

/**
 * 将单轮增量归因切片原子持久化至 `~/.miyoo/projects/<id>/threads/<turnId>.json`（绝不写入项目 `canvas/`），
 * 并维护 `threads/index.json` 轻量元数据索引与上限淘汰（默认保留最近 300 轮）。
 */
export async function saveThreadTurn({ projectDir, profileDir, projectId = null, turn, maxTurns = MAX_STORED_THREAD_TURNS }) {
  if (!profileDir || !isObject(turn)) return null;
  const turnId = typeof turn.turnId === 'string' && SAFE_TURN_ID_RE.test(turn.turnId)
    ? turn.turnId
    : `turn_${randomUUID().slice(0, 12)}`;
  const dir = await resolveSafeThreadsDir(projectDir, profileDir, { create: true });
  if (!dir) return null;

  const file = path.join(dir, `${turnId}.json`);
  const existingStat = await lstat(file).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (existingStat && (existingStat.isSymbolicLink() || !existingStat.isFile())) {
    throw new Error('对话归档文件必须是普通文件');
  }

  let existingPayload = null;
  if (existingStat) {
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8'));
      if (isObject(parsed)) existingPayload = parsed;
    } catch { /* ignore unreadable existing */ }
  }

  const now = new Date().toISOString();
  const payload = {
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
      ? turn.messages.slice(-100)
      : (Array.isArray(existingPayload?.messages) ? existingPayload.messages : []),
    replyExcerpt: cleanInlineText(turn.replyExcerpt ?? existingPayload?.replyExcerpt ?? '', 600),
    status: turn.status ?? existingPayload?.status ?? 'replied',
    source: turn.source ?? existingPayload?.source ?? 'cursor-slice',
    ...(turn.systemNotice
      ? { systemNotice: cleanInlineText(turn.systemNotice, 240) }
      : (existingPayload?.systemNotice ? { systemNotice: existingPayload.systemNotice } : {})),
    createdAt: turn.createdAt ?? existingPayload?.createdAt ?? now,
    updatedAt: now,
  };
  await atomicWriteJson(file, payload);

  const retentionLimit = Math.max(1, Number(maxTurns) || MAX_STORED_THREAD_TURNS);
  await runSerializedIndexUpdate(dir, async () => {
    let entries = await readThreadIndexFile(dir);
    if (!entries) {
      entries = await rebuildThreadIndex(dir);
    }
    const nextEntry = toIndexEntry(payload);
    const filtered = entries.filter(item => item.turnId !== turnId);
    filtered.push(nextEntry);
    filtered.sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')));

    const evicted = filtered.length > retentionLimit
      ? filtered.splice(0, filtered.length - retentionLimit)
      : [];
    await atomicWriteJson(path.join(dir, THREADS_INDEX_FILENAME), {
      version: 1,
      updatedAt: now,
      turns: filtered,
    });
    for (const old of evicted) {
      if (old?.turnId && old.turnId !== turnId && SAFE_TURN_ID_RE.test(old.turnId)) {
        await unlink(path.join(dir, `${old.turnId}.json`)).catch(() => {});
      }
    }
  }).catch(() => {});

  return payload;
}

export async function readThreadTurn({ projectDir, profileDir, turnId }) {
  if (!profileDir || typeof turnId !== 'string' || !SAFE_TURN_ID_RE.test(turnId) || turnId === 'index') return null;
  const dir = await resolveSafeThreadsDir(projectDir, profileDir, { create: false });
  if (!dir) return null;
  const file = path.join(dir, `${turnId}.json`);
  const st = await lstat(file).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (!st || st.isSymbolicLink() || !st.isFile()) return null;
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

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
  const dir = await resolveSafeThreadsDir(projectDir, profileDir, { create: false });
  if (!dir) return [];
  const normSid = sessionId ? (normalizeOrcaSessionId(sessionId) ?? sessionId) : null;
  const cleanAgentId = typeof agentId === 'string' && agentId.trim() ? agentId.trim() : null;
  const allowedSessionIds = new Set();
  if (Array.isArray(sessionIds) || sessionIds instanceof Set) {
    for (const rawSid of sessionIds) {
      const normalized = normalizeOrcaSessionId(rawSid) ?? (typeof rawSid === 'string' && rawSid.trim() ? rawSid.trim() : null);
      if (normalized) allowedSessionIds.add(normalized);
    }
  }

  let indexEntries = await readThreadIndexFile(dir);
  if (!indexEntries) {
    indexEntries = await runSerializedIndexUpdate(dir, async () => (
      (await readThreadIndexFile(dir)) ?? rebuildThreadIndex(dir)
    )).catch(() => rebuildThreadIndex(dir));
  }

  const matchedMeta = [];
  for (const meta of indexEntries) {
    if (!meta || !meta.turnId) continue;
    if (normSid && meta.sessionId !== normSid) continue;
    if (cleanAgentId) {
      const matchesAgent = meta.agentId === cleanAgentId;
      const matchesMappedSession = Boolean(meta.sessionId && allowedSessionIds.has(meta.sessionId));
      if (!matchesAgent && !matchesMappedSession) continue;
    } else if (allowedSessionIds.size > 0 && (!meta.sessionId || !allowedSessionIds.has(meta.sessionId))) {
      continue;
    }
    if (anchorId && !(Array.isArray(meta.anchorIds) && meta.anchorIds.includes(anchorId))) continue;
    if (itemId && !(Array.isArray(meta.itemIds) && meta.itemIds.includes(itemId))) continue;
    matchedMeta.push(meta);
  }

  matchedMeta.sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')));
  const maxItems = Math.max(1, Math.min(200, Number(limit) || 50));
  const selected = matchedMeta.slice(-maxItems);

  const loaded = await Promise.all(
    selected.map(meta => readThreadTurn({ projectDir, profileDir, turnId: meta.turnId })),
  );
  return loaded.filter(Boolean).sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')));
}

/**
 * 构建 `<= 1,000 tokens`（上限 3,000 字符）精简续接胶囊，供 Orca 关标签页后后台静默续跑注入。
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

export function isRecoverableSessionOfflineError(result) {
  if (!result || result.ok) return false;
  const reason = String(result.reason ?? result.state ?? result.code ?? '').trim().toLowerCase();
  if (RECOVERABLE_OFFLINE_REASONS.has(reason)) return true;
  const msg = String(result.message ?? result.error ?? '').toLowerCase();
  return /\b(?:offline|agent_not_found|session_not_found|not_found|fenced|session\s+closed)\b/.test(msg);
}

/**
 * Orca 关标签页后台无感续跑（两步式，绝不伪造 `resume_*` requestId）：
 * 1. `launchSession({ ..., prompt: undefined, focus: false })` 仅静默建空会话并立刻刷新广播新绑定；
 * 2. 用新 `sessionId` 走标准 `adapter.sendToTarget(nextRouting, { text: combinedPrompt })` 获取真实 `requestId`。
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
    focus: false, // 明确后台静默续跑，绝不传 --focus 抢焦点
  });

  if (!launchRes?.ok || !launchRes.sessionId) {
    return {
      ok: false,
      reason: launchRes?.reason || 'silent_resume_failed',
      message: launchRes?.message || '后台续跑会话启动失败',
    };
  }

  const newSessionId = normalizeOrcaSessionId(launchRes.sessionId) ?? launchRes.sessionId;
  const updatedDoc = await replaceSessionInRegistry({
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
  }).catch(() => null);

  const newRecord = updatedDoc?.sessions?.[newSessionId] ?? {
    sessionId: newSessionId,
    agentId: launchRes.agentId ?? null,
  };

  await saveThreadTurn({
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
  }).catch(() => {});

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
        message: error?.message || '后台续跑新会话发送指令异常',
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
