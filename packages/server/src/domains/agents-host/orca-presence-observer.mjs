// @ts-check
import path from 'node:path';
import { disposeQuietly } from '@miyoo/schema/errors';
import { patch, read, StoreError } from '../storage/schema-backup.mjs';
import { getSessionGroupIds, resolveBoardGroupId } from './agent-sessions.mjs';
import { expectedOrcaAgentId } from './host-wakeup.mjs';
import { normalizeOrcaSessionId } from './orca-workspace.mjs';
import { PRESENCE_MAX_TARGETS, sanitizeDisplayName } from '../collab/presence.mjs';
import { isActiveTargetAction } from '../collab/presence-targets.mjs';

const AGENT_PALETTE = ['#C83722', '#D96B5C', '#B2A51C', '#4B8B32', '#147E72', '#435AA8'];

const GENERIC_STOP_WORDS = new Set([
  '页面', '界面', '组件', '样式', '功能', '测试', '修复', '优化', '更新', '修改',
  '代码', '开发', '调试', '问题', '需求', '项目', '画布', '画板', '场景', '分组',
  '重构', '检查', '排查', '调整', '新增', '删除', '默认', '通用', '公共', '基础',
  '未分组', '未命名', '新建', '示例', '演示', '草稿',
  'page', 'view', 'ui', 'ux', 'app', 'fix', 'bug', 'test', 'dev', 'code',
  'update', 'edit', 'demo', 'default', 'new', 'untitled', 'main', 'index',
  'common', 'shared', 'utils', 'src', 'web', 'client', 'server', 'api', 'home',
]);

function pickAgentColor(/** @type {unknown} */ agentId) {
  let hash = 2166136261;
  for (const ch of String(agentId ?? '')) {
    hash = Math.imul(hash ^ (ch.codePointAt(0) ?? 0), 16777619);
  }
  return AGENT_PALETTE[(hash >>> 0) % AGENT_PALETTE.length];
}

function escapeRegExp(/** @type {string} */ value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isInformativeTerm(/** @type {unknown} */ raw, minLen = 2) {
  if (typeof raw !== 'string') return false;
  const cleaned = raw.trim().toLowerCase();
  if ([...cleaned].length < minLen) return false;
  if (GENERIC_STOP_WORDS.has(cleaned)) return false;
  return true;
}

function matchesIdentifier(/** @type {string} */ haystackLower, /** @type {unknown} */ id) {
  if (!isInformativeTerm(id, 3)) return false;
  const needle = /** @type {string} */ (id).trim().toLowerCase();
  const re = new RegExp(`(?:^|[^a-z0-9_-])${escapeRegExp(needle)}(?:$|[^a-z0-9_-])`, 'i');
  return re.test(haystackLower);
}

function matchesTitle(/** @type {string} */ haystackLower, /** @type {unknown} */ title) {
  if (!isInformativeTerm(title, 2)) return false;
  const needle = /** @type {string} */ (title).trim().toLowerCase();
  if (/^[a-z0-9_-]+$/.test(needle)) {
    if (needle.length < 3) return false;
    return matchesIdentifier(haystackLower, needle);
  }
  return haystackLower.includes(needle);
}

function isTopLevelNavScene(/** @type {any} */ group) {
  if (!group || typeof group !== 'object' || !group.id) return false;
  const isSection = group.kind === 'section' || Boolean(group.parent);
  return !isSection && group.nav !== false;
}

/**
 * 为零 MCP 活跃 Orca 会话推导精准目标列表（支持已有画板、0 画板空场景与已绑定分组，仅提泛词不乱猜）。
 */
/** @param {{ session?: any, canvas?: any, boundGroupIds?: any[], ttlMs?: number }} [opts] */
export function inferOrcaSessionTargets({
  session,
  canvas,
  boundGroupIds = [],
  ttlMs = 12_000,
} = {}) {
  if (!session || !canvas || typeof canvas !== 'object') return [];
  const groups = Array.isArray(canvas.groups) ? canvas.groups : [];
  const scenes = Array.isArray(canvas.scenes) ? canvas.scenes : [];
  const navScenes = groups.filter(isTopLevelNavScene);
  const validGroupIds = new Set(groups.map((/** @type {any} */ g) => g?.id).filter(Boolean));

  const textParts = [session.title, session.lastAssistantMessage]
    .filter(v => typeof v === 'string' && v.trim())
    .map(v => v.trim());
  const haystack = textParts.join('\n').toLowerCase();

  /** @type {any[]} */
  const targets = [];
  const coveredGroupIds = new Set();
  const seenBoardIds = new Set();

  if (haystack) {
    for (const board of scenes) {
      if (!board?.id || seenBoardIds.has(board.id)) continue;
      if (matchesIdentifier(haystack, board.id) || matchesTitle(haystack, board.title)) {
        seenBoardIds.add(board.id);
        const groupId = resolveBoardGroupId(canvas, board.id);
        if (groupId) coveredGroupIds.add(groupId);
        targets.push({
          boardId: board.id,
          ...(groupId ? { sceneId: groupId } : {}),
          action: 'editing',
          ttlMs,
        });
      }
    }

    for (const group of navScenes) {
      if (coveredGroupIds.has(group.id)) continue;
      if (matchesIdentifier(haystack, group.id) || matchesTitle(haystack, group.title)) {
        coveredGroupIds.add(group.id);
        targets.push({
          sceneId: group.id,
          action: 'thinking',
          ttlMs,
        });
      }
    }
  }

  for (const rawGroupId of boundGroupIds ?? []) {
    if (typeof rawGroupId !== 'string' || !rawGroupId || !validGroupIds.has(rawGroupId)) continue;
    if (coveredGroupIds.has(rawGroupId)) continue;
    coveredGroupIds.add(rawGroupId);
    targets.push({
      sceneId: rawGroupId,
      action: 'thinking',
      ttlMs,
    });
  }

  if (targets.length === 0 && typeof session.relativePath === 'string' && session.relativePath && session.relativePath !== '.') {
    const segments = session.relativePath
      .split(/[\\/]+/)
      .flatMap((/** @type {any} */ seg) => [seg, ...seg.split(/[-_]+/)])
      .map((/** @type {any} */ s) => s.trim().toLowerCase())
      .filter((/** @type {any} */ s) => isInformativeTerm(s, 3));
    if (segments.length > 0) {
      const matchedGroups = navScenes.filter((/** @type {any} */ group) => {
        const gId = String(group.id ?? '').toLowerCase();
        const gTitle = String(group.title ?? '').toLowerCase();
        return segments.some((/** @type {any} */ seg) => (gId && gId.includes(seg)) || (gTitle && gTitle.includes(seg)));
      });
      if (matchedGroups.length === 1) {
        targets.push({
          sceneId: matchedGroups[0].id,
          action: 'thinking',
          ttlMs,
        });
      }
    }
  }

  return targets.slice(0, PRESENCE_MAX_TARGETS);
}

/**
 * 将当前项目（含子目录）活跃的零 MCP Orca 会话同步写入 presenceHub（显式 MCP 优先接管）。
 */
/** @param {Record<string, any>} [opts] */
export function syncInferredOrcaPresence({
  projectSessions = [],
  presenceHub,
  agentRegistry,
  sessionDoc = null,
  directManager = null,
  canvas = null,
  botSessionIds = null,
  botAgentBySessionId = null,
  activeReceiptSessionIds = null,
  ttlMs = 12_000,
} = {}) {
  if (!presenceHub || typeof presenceHub.upsert !== 'function' || !canvas) {
    return { updated: 0, agentSessionMap: new Map() };
  }
  const liveCandidates = agentRegistry?.listRoutingCandidates?.() ?? [];
  const liveBySid = new Map();
  for (const candidate of liveCandidates) {
    if (!candidate?.agentId) continue;
    for (const rawSid of candidate.activeSessionIds ?? []) {
      const sid = normalizeOrcaSessionId(rawSid);
      if (sid) liveBySid.set(sid, candidate);
    }
    const sid = normalizeOrcaSessionId(candidate?.sessionId);
    if (sid) liveBySid.set(sid, candidate);
  }
  const botSidSet = new Set();
  for (const rawSid of botSessionIds ?? []) {
    const sid = normalizeOrcaSessionId(rawSid);
    if (sid) botSidSet.add(sid);
  }
  for (const rawSid of activeReceiptSessionIds ?? []) {
    const sid = normalizeOrcaSessionId(rawSid);
    if (sid) botSidSet.add(sid);
  }

  let updated = 0;
  const agentSessionMap = new Map();

  for (const session of projectSessions ?? []) {
    if (!session || session.state !== 'working') continue;
    const sid = normalizeOrcaSessionId(session.sessionId);
    if (!sid) continue;
    if (directManager?.hasActiveForSession?.(sid)) continue;

    const persisted = sessionDoc?.sessions?.[sid] ?? null;
    const liveCandidate = liveBySid.get(sid) ?? null;
    const mappedBotId = botAgentBySessionId instanceof Map ? botAgentBySessionId.get(sid) : null;
    const isBotOwnedSession = Boolean(
      mappedBotId
      || (typeof liveCandidate?.agentId === 'string' && liveCandidate.agentId.startsWith('bot:'))
      || (typeof persisted?.agentId === 'string' && persisted.agentId.startsWith('bot:'))
      || botSidSet.has(sid),
    );
    if (isBotOwnedSession) {
      const ownerBotId = mappedBotId
        ?? (typeof liveCandidate?.agentId === 'string' && liveCandidate.agentId.startsWith('bot:') ? liveCandidate.agentId : null)
        ?? (typeof persisted?.agentId === 'string' && persisted.agentId.startsWith('bot:') ? persisted.agentId : null);
      if (ownerBotId) agentSessionMap.set(ownerBotId, sid);
      // 严禁为已归属 Bot 的会话另起 orca-<hash> 独立分身光标；若历史遗留推导分身则顺手清除
      const cloneId = expectedOrcaAgentId(sid);
      const clone = cloneId ? presenceHub.get?.(cloneId) : null;
      if (clone?.source === 'orca-inferred') {
        presenceHub.removeIfPresent?.(cloneId);
      }
      continue;
    }

    const agentId = liveCandidate?.agentId ?? persisted?.agentId ?? expectedOrcaAgentId(sid);
    if (!agentId) continue;
    agentSessionMap.set(agentId, sid);

    const existing = presenceHub.get?.(agentId) ?? null;
    if (existing && (existing.source ?? 'explicit-mcp') !== 'orca-inferred' && existing.action !== 'done' && existing.action !== 'idle') {
      continue;
    }

    const boundGroupIds = sessionDoc ? getSessionGroupIds(sessionDoc, sid).filter(Boolean) : [];
    let targets = inferOrcaSessionTargets({ session, canvas, boundGroupIds, ttlMs });
    // 零 MCP 会话滞回保持（Hysteresis）：working 连续期间未命中画板词时延续上一拍锁定靶点，防 12s 闪退再冒出
    if (!targets.length && existing && existing.source === 'orca-inferred' && isActiveTargetAction(existing.action)) {
      const prevTargets = Array.isArray(existing.targets) && existing.targets.length > 0
        ? existing.targets.filter((/** @type {any} */ t) => t && (t.boardId || t.sceneId))
        : (existing.boardId || existing.sceneId
            ? [{
                ...(existing.boardId ? { boardId: existing.boardId } : {}),
                ...(existing.sceneId ? { sceneId: existing.sceneId } : {}),
                action: existing.action,
                ttlMs,
              }]
            : []);
      if (prevTargets.length > 0) {
        targets = prevTargets.map((/** @type {any} */ { expiresAt: _expiresAt, ...rest }) => ({
          ...rest,
          ttlMs,
        }));
      }
    }
    if (!targets.length) continue;

    const displayName = sanitizeDisplayName(
      session.title || persisted?.label || existing?.name || session.provider || agentId,
      40,
    ) ?? agentId.slice(0, 40);
    const agentType = sanitizeDisplayName(session.provider || persisted?.provider || '', 64) || undefined;
    const sessionTitle = sanitizeDisplayName(session.title || persisted?.label || '', 60) || undefined;

    try {
      presenceHub.upsert({
        agentId,
        name: displayName,
        color: liveCandidate?.color ?? pickAgentColor(agentId),
        ...(agentType ? { agentType } : {}),
        ...(sessionTitle ? { sessionTitle } : {}),
        source: 'orca-inferred',
        targets,
        action: targets[0].action,
        ttlMs,
      });
      updated += 1;
    } catch { /* 忽略偶发容量或校验异常 */ }
  }

  return { updated, agentSessionMap };
}

/**
 * 落盘孤儿 `x-agent-status: 'building'` 自动清洗与僵尸占位板防转圈收口：
 * - 已有真实 URL 但仍残留 `x-agent-status: 'building'` 且当前无活跃 Agent `generating` 的画板：清除瞬态字段；
 * - 所属会话结束/异常退出（`endedAgentIds` 非空）时，扫描该会话仍停留在 `x-agent-status: 'building'` 的占位骨架板，
 *   清理残留活跃光标并将其转为 `x-agent-status: 'interrupted'` + `x-agent-interrupted: { resumable: true, ... }`，不留永久转圈僵尸板；
 * - 同步 `layoutGuard.recordKnownPatch` 防误报外部修改。
 */
/** @param {Record<string, any>} [opts] */
export async function reconcileOrphanBuildingBoards({
  descDir,
  presenceHub = null,
  layoutGuard = null,
  endedAgentIds = null,
  now = new Date().toISOString(),
} = {}) {
  if (!descDir) return { cleanedBoardIds: [], interruptedBoardIds: [] };
  const endedSet = new Set(
    Array.isArray(endedAgentIds) || endedAgentIds instanceof Set
      ? [...endedAgentIds].filter(id => typeof id === 'string' && id.trim())
      : [],
  );
  if (endedSet.size > 0 && presenceHub?.removeIfPresent) {
    for (const aid of endedSet) {
      try {
        const cur = presenceHub.get?.(aid);
        if (cur && cur.action !== 'done' && cur.action !== 'idle') {
          presenceHub.removeIfPresent(aid);
        }
      } catch (err) { void disposeQuietly(() => { if (err) return undefined; }); }
    }
  }

  const canvasFile = path.join(descDir, 'canvas.json');
  let initial;
  try {
    initial = await read(canvasFile);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'ENOENT') return { cleanedBoardIds: [], interruptedBoardIds: [] };
    return { cleanedBoardIds: [], interruptedBoardIds: [] };
  }

  const activeGeneratingBoardIds = new Set();
  const liveAgents = presenceHub?.snapshot?.()?.agents ?? [];
  for (const agent of liveAgents) {
    if (!agent || endedSet.has(agent.agentId)) continue;
    if (Array.isArray(agent.targets) && agent.targets.length > 0) {
      for (const target of agent.targets) {
        if (target?.boardId && target.action === 'generating') {
          activeGeneratingBoardIds.add(target.boardId);
        }
      }
    } else if (agent.boardId && agent.action === 'generating') {
      activeGeneratingBoardIds.add(agent.boardId);
    }
  }

  const shouldCleanUrlBoard = (/** @type {any} */ board) => {
    if (!board || board['x-agent-status'] !== 'building') return false;
    if (activeGeneratingBoardIds.has(board.id)) return false;
    const src = board.source;
    return Boolean(src && src.kind === 'url' && (
      (typeof src.url === 'string' && src.url.trim())
      || (typeof src.path === 'string' && src.path.trim())
    ));
  };

  const shouldInterruptPlaceholder = (/** @type {any} */ board) => {
    if (endedSet.size === 0) return false;
    if (!board || board['x-agent-status'] !== 'building') return false;
    if (activeGeneratingBoardIds.has(board.id)) return false;
    const isPlaceholder = !board.source || board.source.kind === 'placeholder';
    if (!isPlaceholder) return false;
    const owner = typeof board['x-agent-owner'] === 'string' && board['x-agent-owner'].trim()
      ? board['x-agent-owner'].trim()
      : null;
    if (owner) return endedSet.has(owner);
    return activeGeneratingBoardIds.size === 0;
  };

  const hasCandidates = (initial.data?.scenes ?? []).some(
    (/** @type {any} */ board) => shouldCleanUrlBoard(board) || shouldInterruptPlaceholder(board),
  );
  if (!hasCandidates) return { cleanedBoardIds: [], interruptedBoardIds: [] };

  /** @type {string[]} */
  const cleanedBoardIds = [];
  /** @type {string[]} */
  const interruptedBoardIds = [];
  for (let attempt = 0; attempt < 4; attempt += 1) {
    let current;
    try {
      current = attempt === 0 ? initial : await read(canvasFile);
    } catch {
      return { cleanedBoardIds: [], interruptedBoardIds: [] };
    }
    /** @type {string[]} */
    const batchCleaned = [];
    /** @type {string[]} */
    const batchInterrupted = [];
    try {
      const written = await patch(canvasFile, (/** @type {any} */ canvas) => {
        if (!Array.isArray(canvas?.scenes)) return canvas;
        for (const board of canvas.scenes) {
          if (shouldCleanUrlBoard(board)) {
            delete board['x-agent-status'];
            delete board['x-agent-owner'];
            delete board['x-agent-interrupted'];
            batchCleaned.push(board.id);
          } else if (shouldInterruptPlaceholder(board)) {
            const owner = typeof board['x-agent-owner'] === 'string' && board['x-agent-owner'].trim()
              ? board['x-agent-owner'].trim()
              : null;
            board['x-agent-status'] = 'interrupted';
            board['x-agent-interrupted'] = {
              reason: 'session_ended',
              at: now,
              resumable: true,
              ...(owner ? { agentId: owner } : {}),
            };
            batchInterrupted.push(board.id);
          }
        }
        return canvas;
      }, { expectedEtag: current.etag });
      if (batchCleaned.length > 0 || batchInterrupted.length > 0) {
        layoutGuard?.recordKnownPatch?.('canvas', written.etag, written.data);
        cleanedBoardIds.push(...batchCleaned);
        interruptedBoardIds.push(...batchInterrupted);
      }
      return { cleanedBoardIds, interruptedBoardIds };
    } catch (error) {
      if (error instanceof StoreError && error.code === 'ETAG_CONFLICT' && attempt < 3) {
        continue;
      }
      return { cleanedBoardIds: [], interruptedBoardIds: [] };
    }
  }
  return { cleanedBoardIds, interruptedBoardIds };
}
