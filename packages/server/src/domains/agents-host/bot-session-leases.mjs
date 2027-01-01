// @ts-check
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { readAgentSessions } from './agent-sessions.mjs';
import { buildBotAgentId } from './host-bots.mjs';
import { readAllDeliveryReceipts } from './host-wakeup-receipts.mjs';
import { normalizeOrcaSessionId } from './orca-workspace.mjs';
import { sanitizeDisplayName } from '../collab/presence-targets.mjs';
import { safeEqualText } from '../kernel/runtime-utils.mjs';

const BOT_AGENT_ID_RE = /^bot:([a-z0-9_-]+):([A-Za-z0-9._:-]{1,60})$/i;
const GENERIC_CLIENT_NAME_RE = /^(claude(?:[- ]code)?|codex|antigravity|cursor|opencode|gemini|agent|bot)$/i;

/** @param {unknown} agentId */
export function isBotAgentId(agentId) {
  return typeof agentId === 'string' && agentId.length <= 64 && BOT_AGENT_ID_RE.test(agentId);
}

/** @param {unknown} name */
function isGenericClientName(name) {
  return typeof name === 'string' && GENERIC_CLIENT_NAME_RE.test(name.trim());
}

/** @param {any} provided @param {any} expected */
function matchesToken(provided, expected) {
  return Boolean(provided) && safeEqualText(provided, expected);
}

/**
 * 清理过期的多会话租约条目并同步主 sessionId / expiresAt。
 * @param {any} entry
 * @param {number} now
 */
export function pruneEntrySessions(entry, now) {
  if (!(entry?.activeSessions instanceof Map)) {
    return { changed: false, empty: entry.expiresAt <= now, removedSessionIds: [] };
  }
  /** @type {string[]} */
  const removedSessionIds = [];
  for (const [sid, lease] of entry.activeSessions) {
    if (!lease || lease.expiresAt <= now) {
      entry.activeSessions.delete(sid);
      removedSessionIds.push(sid);
    }
  }
  if (entry.activeSessions.size === 0) {
    return { changed: removedSessionIds.length > 0, empty: true, removedSessionIds };
  }
  let changed = removedSessionIds.length > 0;
  let maxExpiry = 0;
  /** @type {any} */
  let freshest = null;
  for (const lease of entry.activeSessions.values()) {
    if (lease.expiresAt > maxExpiry) maxExpiry = lease.expiresAt;
    if (!freshest || lease.lastHeartbeatAt >= freshest.lastHeartbeatAt) freshest = lease;
  }
  if (!entry.sessionId || !entry.activeSessions.has(entry.sessionId)) {
    entry.sessionId = freshest.sessionId;
    if (freshest.sessionTitle !== undefined) entry.sessionTitle = freshest.sessionTitle ?? entry.sessionTitle ?? null;
    changed = true;
  }
  if (maxExpiry > 0) entry.expiresAt = maxExpiry;
  return { changed, empty: false, removedSessionIds };
}

/** @param {any} entry @param {number} [now] */
export function getEntryActiveSessionIds(entry, now = Date.now()) {
  if (entry?.activeSessions instanceof Map) {
    return [...entry.activeSessions.values()]
      .filter(lease => lease && lease.expiresAt > now)
      .map(lease => lease.sessionId);
  }
  return entry?.sessionId && entry.expiresAt > now ? [entry.sessionId] : [];
}

/** @param {any} entry @param {string} provided @param {number} [now] */
export function entryMatchesLeaseToken(entry, provided, now = Date.now()) {
  if (!provided) return false;
  if (matchesToken(provided, entry.leaseToken)) return true;
  if (entry?.activeSessions instanceof Map) {
    for (const lease of entry.activeSessions.values()) {
      if (lease && lease.expiresAt > now && matchesToken(provided, lease.leaseToken)) return true;
    }
  }
  return false;
}

/**
 * 为 `bot:<host>:<botId>` 计算多活跃会话租约与权威展示名，避免 Home Chat 与子会话 409 互踢或被通用客户端名覆盖。
 * @param {Record<string, any>} opts
 */
export function prepareRegistrationLease({
  existing,
  validated,
  isBotPrincipal,
  customSessionAllowed,
  leaseToken,
  requireLease,
  authoritativeName,
  authoritativeAgentType,
  cachedTitle,
  now,
  fail,
}) {
  const botMultiSession = Boolean(isBotPrincipal && customSessionAllowed && validated.sessionId);
  /** @type {Map<string, any> | null} */
  let activeSessions = existing?.activeSessions instanceof Map ? new Map(existing.activeSessions) : null;
  if (botMultiSession && !activeSessions) {
    activeSessions = new Map();
    if (existing?.sessionId) {
      activeSessions.set(existing.sessionId, {
        sessionId: existing.sessionId,
        lastHeartbeatAt: now,
        expiresAt: existing.expiresAt,
        leaseToken: existing.leaseToken,
        sessionTitle: existing.sessionTitle ?? null,
      });
    }
  }
  /** @type {string | null} */
  let issuedLeaseToken = null;
  if (existing) {
    if (botMultiSession && activeSessions) {
      const existingLease = activeSessions.get(validated.sessionId);
      if (existingLease && existingLease.expiresAt > now) {
        if ((requireLease || leaseToken !== null)
          && !matchesToken(leaseToken, existingLease.leaseToken)
          && !matchesToken(leaseToken, existing.leaseToken)) {
          fail(403, 'Agent 租约令牌缺失或无效');
        }
        issuedLeaseToken = existingLease.leaseToken;
      } else {
        issuedLeaseToken = randomBytes(24).toString('hex');
      }
    } else {
      if (existing.sessionId !== validated.sessionId) {
        fail(409, '已存在且未过期的 Agent 不允许更换 Orca 会话，请先注销或等待过期');
      }
      if ((requireLease || leaseToken !== null) && !matchesToken(leaseToken, existing.leaseToken)) {
        fail(403, 'Agent 租约令牌缺失或无效');
      }
      issuedLeaseToken = existing.leaseToken;
    }
  }
  const nextLeaseToken = issuedLeaseToken ?? randomBytes(24).toString('hex');
  const cleanAuthName = isBotPrincipal && authoritativeName ? sanitizeDisplayName(authoritativeName, 40) : null;
  const resolvedAuthName = cleanAuthName ?? (isBotPrincipal ? (existing?.authoritativeName ?? null) : null);
  const preservedBotName = isBotPrincipal
    && existing?.name
    && existing.name !== validated.agentId
    && !isGenericClientName(existing.name)
    && (isGenericClientName(validated.name) || validated.name === validated.agentId)
    ? existing.name
    : null;
  const effectiveName = resolvedAuthName || preservedBotName || validated.name;
  const cleanAuthType = isBotPrincipal && authoritativeAgentType ? sanitizeDisplayName(authoritativeAgentType, 64) : null;
  const effectiveAgentType = cleanAuthType ?? validated.agentType ?? existing?.agentType ?? null;
  let nextExpiresAt = now + validated.ttlMs;
  if (botMultiSession && activeSessions && validated.sessionId) {
    const incomingTitle = validated.sessionTitle ?? activeSessions.get(validated.sessionId)?.sessionTitle ?? cachedTitle ?? null;
    activeSessions.set(validated.sessionId, {
      sessionId: validated.sessionId,
      lastHeartbeatAt: now,
      expiresAt: now + validated.ttlMs,
      leaseToken: nextLeaseToken,
      sessionTitle: incomingTitle,
    });
    nextExpiresAt = Math.max(...[...activeSessions.values()].map(lease => lease.expiresAt));
  }
  return { nextLeaseToken, resolvedAuthName, effectiveName, effectiveAgentType, activeSessions, nextExpiresAt };
}

/** @param {any} existing @param {string | null} leaseToken @param {number} now */
export function removeBotSessionLease(existing, leaseToken, now) {
  if (!leaseToken || !(existing?.activeSessions instanceof Map)) return { partialRemoved: false };
  /** @type {string | null} */
  let matchedSid = null;
  for (const [sid, lease] of existing.activeSessions) {
    if (lease && matchesToken(leaseToken, lease.leaseToken)) {
      matchedSid = sid;
      break;
    }
  }
  if (!matchedSid) return { partialRemoved: false };
  existing.activeSessions.delete(matchedSid);
  return { partialRemoved: !pruneEntrySessions(existing, now).empty };
}

/** @param {any} authResult */
export function parseCustomSessionAuth(authResult) {
  const allowed = Boolean(
    authResult === true
    || (authResult && typeof authResult === 'object' && (authResult.allowed === true || authResult.ok === true)),
  );
  const authoritativeName = authResult && typeof authResult === 'object' && typeof authResult.name === 'string'
    ? authResult.name
    : null;
  const authoritativeAgentType = authResult && typeof authResult === 'object' && typeof authResult.agentType === 'string'
    ? authResult.agentType
    : null;
  return { allowed, authoritativeName, authoritativeAgentType };
}

/** @param {Record<string, any>} opts */
export async function collectBotSessionContext({
  agentRegistry,
  cachedDoc,
  observedEntries = [],
  projectDir,
  descDir = null,
  profileDir,
  deliveries = null,
  batches = null,
  onError = null,
}) {
  /** @type {Set<string>} */
  const botSessionIds = new Set();
  /** @type {Map<string, string>} */
  const botAgentBySessionId = new Map();
  /** @type {Map<string, Set<string>>} */
  const botSessionIdsByAgentId = new Map();
  const record = (/** @type {string | null | undefined} */ agentId, /** @type {string | null | undefined} */ rawSid) => {
    if (typeof agentId !== 'string' || !agentId.startsWith('bot:')) return;
    const sid = normalizeOrcaSessionId(rawSid);
    if (!sid) return;
    botSessionIds.add(sid);
    botAgentBySessionId.set(sid, agentId);
    let set = botSessionIdsByAgentId.get(agentId);
    if (!set) {
      set = new Set();
      botSessionIdsByAgentId.set(agentId, set);
    }
    set.add(sid);
  };
  for (const candidate of agentRegistry?.listRoutingCandidates?.() ?? []) {
    if (typeof candidate?.agentId !== 'string' || !candidate.agentId.startsWith('bot:')) continue;
    for (const sid of candidate.activeSessionIds ?? []) record(candidate.agentId, sid);
    if (candidate.sessionId) record(candidate.agentId, candidate.sessionId);
  }
  for (const persisted of Object.values(cachedDoc?.sessions ?? {})) {
    record(persisted?.agentId, persisted?.sessionId);
  }
  for (const [aid, sids] of observedEntries) {
    for (const sid of sids) record(aid, sid);
  }
  let receiptMap = deliveries;
  if (!receiptMap && projectDir && profileDir) {
    receiptMap = await readAllDeliveryReceipts({ projectDir, profileDir }).catch((/** @type {unknown} */ error) => {
      onError?.('collectBotSessionContext-readReceipts', error);
      return {};
    });
  }
  for (const receipt of Object.values(receiptMap ?? {})) {
    if (!receipt || typeof receipt !== 'object' || receipt.state === 'failed_not_sent') continue;
    const isBotReceipt = receipt.kind === 'bot' || (typeof receipt.agentId === 'string' && receipt.agentId.startsWith('bot:'));
    if (!isBotReceipt) continue;
    const botAgentId = (typeof receipt.agentId === 'string' && receipt.agentId.startsWith('bot:'))
      ? receipt.agentId
      : (receipt.host && receipt.botId ? buildBotAgentId(receipt.host, receipt.botId) : null);
    if (botAgentId && receipt.sessionId) record(botAgentId, receipt.sessionId);
    if (botAgentId && receipt.executorSessionId) record(botAgentId, receipt.executorSessionId);
  }
  let batchList = Array.isArray(batches) ? batches : null;
  if (!batchList && descDir) {
    try {
      const rawChanges = JSON.parse(await readFile(path.join(descDir, 'changes.json'), 'utf8'));
      if (Array.isArray(rawChanges?.batches)) batchList = rawChanges.batches;
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error)?.code !== 'ENOENT') {
        onError?.('collectBotSessionContext-readChanges', error);
      }
    }
  }
  for (const batch of batchList ?? []) {
    if (!batch || typeof batch !== 'object') continue;
    if (typeof batch.agentId === 'string' && batch.agentId.startsWith('bot:') && batch.executorSessionId) {
      record(batch.agentId, batch.executorSessionId);
    }
  }
  return { botSessionIds, botAgentBySessionId, botSessionIdsByAgentId };
}

/**
 * 为 Bot 路由附加项目上下文与显式持久化会话 ID（供项目专属总管频道优先路由使用）。
 * @param {any} routing
 * @param {{ projectDir?: string | null, projectName?: string | null, agentSessions?: any, deliveries?: Record<string, any> | null }} [ctx]
 */
export function attachBotProjectContext(routing, { projectDir = null, projectName = null, agentSessions = null, deliveries = null } = {}) {
  if (!routing?.ok || routing.kind !== 'bot') return routing;
  const preferredSessionIds = collectPreferredBotSessionIds({
    botAgentId: routing.agentId ?? null,
    botId: routing.botId ?? null,
    host: routing.host ?? 'orca',
    agentSessions,
    deliveries,
  });
  return {
    ...routing,
    ...(projectDir ? { projectDir } : {}),
    ...(projectName ? { projectName } : {}),
    preferredSessionIds,
  };
}

/**
 * 读取当前项目持久化的 Bot 会话与回执并附加至 Bot 路由上下文。
 * @param {{ routing: any, projectDir: string, profileDir?: string | null, projectId: string, projectName?: string | null }} opts
 */
export async function hydrateBotProjectContext({ routing, projectDir, profileDir = null, projectId, projectName = null }) {
  if (!routing?.ok || routing.kind !== 'bot') return routing;
  const warn = (/** @type {string} */ scope) => (/** @type {unknown} */ err) => {
    console.warn(`[miyoo-bot-context] ${scope}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  };
  const [agentSessions, deliveries] = profileDir
    ? await Promise.all([
        readAgentSessions({ projectDir, profileDir, projectId }).catch(warn('readAgentSessions')),
        readAllDeliveryReceipts({ projectDir, profileDir }).catch(warn('readAllDeliveryReceipts')),
      ])
    : [null, null];
  return attachBotProjectContext(routing, { projectDir, projectName, agentSessions, deliveries });
}

/**
 * 收集当前项目归属指定 Bot 的显式持久化会话 ID（供项目专属总管子会话优先路由使用）。
 * 按最新活动时间倒序返回规范化后的 `orca_session_id:...` 去重数组。
 * @param {{ botAgentId?: string | null, botId?: string | null, host?: string | null, agentSessions?: any, deliveries?: Record<string, any> | null }} [opts]
 * @returns {string[]}
 */
export function collectPreferredBotSessionIds({
  botAgentId = null,
  botId = null,
  host = 'orca',
  agentSessions = null,
  deliveries = null,
} = {}) {
  const effectiveBotAgentId = (typeof botAgentId === 'string' && botAgentId.startsWith('bot:'))
    ? botAgentId.trim()
    : (botId ? buildBotAgentId(host || 'orca', botId) : null);
  if (!effectiveBotAgentId) return [];
  /** @type {Array<{ sid: string, ts: number }>} */
  const ranked = [];
  const seen = new Set();
  const push = (/** @type {unknown} */ rawSid, /** @type {unknown} */ rawTs) => {
    const sid = normalizeOrcaSessionId(rawSid);
    if (!sid || seen.has(sid)) return;
    seen.add(sid);
    const parsedTs = typeof rawTs === 'string' ? Date.parse(rawTs) : (typeof rawTs === 'number' ? rawTs : 0);
    ranked.push({ sid, ts: Number.isFinite(parsedTs) ? parsedTs : 0 });
  };
  for (const persisted of Object.values(agentSessions?.sessions ?? {})) {
    if (!persisted || typeof persisted !== 'object') continue;
    if (persisted.agentId !== effectiveBotAgentId) continue;
    push(persisted.sessionId, persisted.updatedAt ?? persisted.lastSeenAt ?? persisted.createdAt ?? 0);
  }
  for (const receipt of Object.values(deliveries ?? {})) {
    if (!receipt || typeof receipt !== 'object' || receipt.state === 'failed_not_sent') continue;
    const isBotReceipt = receipt.kind === 'bot' || (typeof receipt.agentId === 'string' && receipt.agentId.startsWith('bot:'));
    if (!isBotReceipt) continue;
    const receiptBotId = (typeof receipt.agentId === 'string' && receipt.agentId.startsWith('bot:'))
      ? receipt.agentId
      : (receipt.host && receipt.botId ? buildBotAgentId(receipt.host, receipt.botId) : null);
    if (receiptBotId !== effectiveBotAgentId) continue;
    if (receipt.sessionId) {
      push(receipt.sessionId, receipt.updatedAt ?? receipt.createdAt ?? 0);
    }
  }
  ranked.sort((a, b) => b.ts - a.ts);
  return ranked.map(entry => entry.sid);
}

/** @param {Record<string, any>} opts */
export async function resolveAuthorizedBot({ agentId, hostAdapter, cachedDoc, projectDir, profileDir, onError = null }) {
  if (!isBotAgentId(agentId)) return false;
  if (typeof hostAdapter?.listBots === 'function') {
    const listed = await hostAdapter.listBots({ force: false }).catch((/** @type {unknown} */ error) => {
      onError?.('resolveAuthorizedBot-listBots', error);
      return null;
    });
    if (listed?.ok && Array.isArray(listed.bots)) {
      const hit = listed.bots.find((/** @type {any} */ bot) => bot && buildBotAgentId(bot.host ?? 'orca', bot.id) === agentId);
      if (hit) {
        return {
          allowed: true,
          name: sanitizeDisplayName(hit.name, 40) || undefined,
          agentType: typeof hit.host === 'string' && hit.host.trim() ? hit.host.trim().toLowerCase() : 'orca',
        };
      }
    }
  }
  for (const persisted of Object.values(cachedDoc?.sessions ?? {})) {
    if (persisted?.agentId === agentId) {
      return { allowed: true, name: sanitizeDisplayName(persisted.label, 40) || undefined };
    }
  }
  if (projectDir && profileDir) {
    const receipts = await readAllDeliveryReceipts({ projectDir, profileDir }).catch((/** @type {unknown} */ error) => {
      onError?.('resolveAuthorizedBot-readReceipts', error);
      return {};
    });
    for (const receipt of Object.values(receipts ?? {})) {
      if (!receipt || typeof receipt !== 'object') continue;
      const receiptBotId = (typeof receipt.agentId === 'string' && receipt.agentId.startsWith('bot:'))
        ? receipt.agentId
        : (receipt.host && receipt.botId ? buildBotAgentId(receipt.host, receipt.botId) : null);
      if (receiptBotId === agentId) return { allowed: true };
    }
  }
  return false;
}

/**
 * 评估某 Agent 关联的全部 Orca 会话状态（支持多会话 Bot 租约集）。
 * @param {Set<string>} sids
 * @param {Map<string, any>} nextMeta
 * @param {{ directManager?: any, gracefulStates: Set<string>, immediateStates: Set<string> }} opts
 */
export function evaluateAgentSessionsState(sids, nextMeta, { directManager, gracefulStates, immediateStates }) {
  let hasActiveDirect = false;
  let hasWorking = false;
  let hasUnknownActive = false;
  let hasGraceful = false;
  let allImmediateOrMissing = true;
  /** @type {string[]} */
  const missingSids = [];
  for (const sid of sids) {
    if (directManager?.hasActiveForSession?.(sid)) {
      hasActiveDirect = true;
      break;
    }
    const nextInfo = nextMeta.get(sid);
    const nextState = nextInfo?.state ?? null;
    if (!nextInfo) {
      missingSids.push(sid);
      continue;
    }
    if (nextState === 'working') {
      hasWorking = true;
      allImmediateOrMissing = false;
      continue;
    }
    if (immediateStates.has(nextState)) continue;
    allImmediateOrMissing = false;
    if (gracefulStates.has(nextState)) hasGraceful = true;
    else hasUnknownActive = true;
  }
  return { hasActiveDirect, hasWorking, hasUnknownActive, hasGraceful, allImmediateOrMissing, missingSids };
}
