export const PRESENCE_MAX_TTL_MS = 600_000;
export const ANNOUNCE_WRITE_TTL_MS = 30_000;
export const DONE_LINGER_TTL_MS = 2_500;
export const PRESENCE_MAX_TARGETS = 20;
const PRESENCE_MAX_ITEM_ID_LENGTH = 2048;
const maxAgents = 32;
const maxBytes = 64 * 1024;
const palette = ['#7c3aed', '#0369a1', '#047857', '#be185d', '#b45309', '#4338ca', '#b91c1c', '#0e7490'];
const actions = ['thinking', 'generating', 'editing', 'reviewing', 'queued', 'done', 'idle'];
const fields = [
  'agentId', 'name', 'color', 'agentType', 'sessionTitle', 'sceneId', 'boardId',
  'x', 'y', 'action', 'label', 'ttlMs',
  'selector', 'itemId', 'batchId', 'route', 'anchor',
  'targets', 'boardIds', 'mergeTargets', 'removeBoardIds', 'removeTargetKeys',
];
const targetFields = [
  'targetKey', 'boardId', 'sceneId', 'itemId', 'selector',
  'anchor', 'x', 'y', 'route', 'action', 'label', 'ttlMs', 'expiresAt',
];
const chars = (value, min, max) => typeof value === 'string' && [...value].length >= min && [...value].length <= max;
export const validAgentId = value => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(value);

function hashString(value) {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
  }
  return (hash >>> 0).toString(36);
}

export function deriveTargetKey(target = {}) {
  if (typeof target.targetKey === 'string' && target.targetKey.trim()) {
    const raw = target.targetKey.trim();
    return raw.length <= 256 ? raw : `${raw.slice(0, 240)}:${hashString(raw)}`;
  }
  let base;
  if (target.itemId) base = `item:${target.itemId}`;
  else if (target.boardId && target.selector) base = `selector:${target.boardId}:${target.selector}`;
  else if (target.boardId) base = `board:${target.boardId}`;
  else if (target.sceneId) base = `scene:${target.sceneId}`;
  else if (Number.isFinite(target.x) && Number.isFinite(target.y)) base = `point:${Math.round(target.x)}:${Math.round(target.y)}`;
  else base = 'default';
  return base.length <= 256 ? base : `${base.slice(0, 240)}:${hashString(base)}`;
}

function isActiveTargetAction(action) {
  return action !== 'done' && action !== 'idle';
}

function trimTargets(list, max = PRESENCE_MAX_TARGETS) {
  const byKey = new Map();
  for (const entry of list) {
    if (!entry) continue;
    const key = entry.targetKey || deriveTargetKey(entry);
    if (byKey.has(key)) byKey.delete(key);
    byKey.set(key, { ...entry, targetKey: key });
  }
  const deduped = [...byKey.values()];
  if (deduped.length <= max) return deduped;
  const active = deduped.filter(t => isActiveTargetAction(t.action));
  if (active.length >= max) return active.slice(-max);
  const passive = deduped.filter(t => !isActiveTargetAction(t.action));
  return [...passive.slice(-(max - active.length)), ...active];
}

function stripTopLevelTargetFields(agent) {
  const {
    boardId: _boardId,
    sceneId: _sceneId,
    itemId: _itemId,
    selector: _selector,
    anchor: _anchor,
    x: _x,
    y: _y,
    route: _route,
    ...rest
  } = agent;
  return rest;
}

function pickTopLevelTargetFields(target) {
  return {
    ...(target.boardId !== undefined ? { boardId: target.boardId } : {}),
    ...(target.sceneId !== undefined ? { sceneId: target.sceneId } : {}),
    ...(target.itemId !== undefined ? { itemId: target.itemId } : {}),
    ...(target.selector !== undefined ? { selector: target.selector } : {}),
    ...(target.anchor !== undefined ? { anchor: target.anchor } : {}),
    ...(target.x !== undefined ? { x: target.x } : {}),
    ...(target.y !== undefined ? { y: target.y } : {}),
    ...(target.route !== undefined ? { route: target.route } : {}),
    ...(target.action !== undefined ? { action: target.action } : {}),
    ...(target.label !== undefined ? { label: target.label } : {}),
  };
}

function snapshotTargetFromState(state, expiresAt) {
  return {
    targetKey: deriveTargetKey(state),
    ...(state.boardId !== undefined ? { boardId: state.boardId } : {}),
    ...(state.sceneId !== undefined ? { sceneId: state.sceneId } : {}),
    ...(state.itemId !== undefined ? { itemId: state.itemId } : {}),
    ...(state.selector !== undefined ? { selector: state.selector } : {}),
    ...(state.anchor !== undefined ? { anchor: state.anchor } : {}),
    ...(state.x !== undefined ? { x: state.x } : {}),
    ...(state.y !== undefined ? { y: state.y } : {}),
    ...(state.route !== undefined ? { route: state.route } : {}),
    action: state.action,
    ...(state.label !== undefined ? { label: state.label } : {}),
    expiresAt,
  };
}

function hasTargetLocator(state) {
  return Boolean(
    state?.boardId !== undefined
    || state?.sceneId !== undefined
    || state?.itemId !== undefined
    || state?.selector !== undefined
    || (Number.isFinite(state?.x) && Number.isFinite(state?.y)),
  );
}

export function sanitizeDisplayName(value, maxLen = 40) {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/\p{C}+/gu, ' ').trim().replace(/\s+/g, ' ');
  if (!cleaned) return null;
  return [...cleaned].slice(0, maxLen).join('');
}

class PresenceError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function validateTarget(input, defaults, now) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !targetFields.includes(key))) {
    throw new PresenceError(422, '光标目标字段无效');
  }
  const {
    targetKey, sceneId, boardId, x, y,
    action = defaults.action, label = defaults.label, ttlMs = defaults.ttlMs,
    expiresAt: rawExpiresAt,
    selector, itemId, route, anchor,
  } = input;
  const position = value => value === undefined || (Number.isFinite(value) && (!boardId || value >= 0 && value <= 1));
  const validAnchor = anchor === undefined || (
    Boolean(anchor) && typeof anchor === 'object' && !Array.isArray(anchor)
    && Number.isFinite(anchor.x) && anchor.x >= 0 && anchor.x <= 1
    && Number.isFinite(anchor.y) && anchor.y >= 0 && anchor.y <= 1
  );
  if ((targetKey !== undefined && !chars(targetKey, 1, 256)) ||
      (sceneId !== undefined && !chars(sceneId, 1, 128)) || (boardId !== undefined && !chars(boardId, 1, 128)) ||
      (selector !== undefined && !chars(selector, 1, 512)) || (itemId !== undefined && !chars(itemId, 1, PRESENCE_MAX_ITEM_ID_LENGTH)) ||
      (route !== undefined && !chars(route, 1, 256)) ||
      !validAnchor || !position(x) || !position(y) || !actions.includes(action) ||
      (label !== undefined && !chars(label, 0, 80)) ||
      (rawExpiresAt !== undefined && (!Number.isFinite(rawExpiresAt) || rawExpiresAt <= 0)) ||
      !Number.isInteger(ttlMs) || ttlMs < 1000 || ttlMs > PRESENCE_MAX_TTL_MS) {
    throw new PresenceError(422, '光标目标值无效');
  }
  const expiresAt = rawExpiresAt !== undefined
    ? Math.min(now + PRESENCE_MAX_TTL_MS, Math.max(now + 1000, Math.round(rawExpiresAt)))
    : now + ttlMs;
  const resolved = {
    ...(targetKey !== undefined ? { targetKey } : {}),
    ...(boardId !== undefined ? { boardId } : {}),
    ...(sceneId !== undefined ? { sceneId } : {}),
    ...(itemId !== undefined ? { itemId } : {}),
    ...(selector !== undefined ? { selector } : {}),
    ...(anchor !== undefined ? { anchor: { x: anchor.x, y: anchor.y } } : {}),
    ...(x !== undefined ? { x } : {}),
    ...(y !== undefined ? { y } : {}),
    ...(route !== undefined ? { route } : {}),
    action,
    ...(label !== undefined ? { label } : {}),
    expiresAt,
  };
  return { ...resolved, targetKey: deriveTargetKey(resolved) };
}

function validate(input, now = Date.now()) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !fields.includes(key))) {
    throw new PresenceError(422, '光标状态字段无效');
  }
  const {
    agentId, name, color, agentType, sessionTitle, sceneId, boardId, x, y,
    action = 'editing', label, ttlMs = 12000,
    selector, itemId, batchId, route, anchor,
    targets: rawTargets, boardIds: rawBoardIds,
    mergeTargets: rawMergeTargets,
    removeBoardIds: rawRemoveBoardIds,
    removeTargetKeys: rawRemoveTargetKeys,
  } = input;
  const position = value => value === undefined || (Number.isFinite(value) && (!boardId || value >= 0 && value <= 1));
  const validAnchor = anchor === undefined || (
    Boolean(anchor) && typeof anchor === 'object' && !Array.isArray(anchor)
    && Number.isFinite(anchor.x) && anchor.x >= 0 && anchor.x <= 1
    && Number.isFinite(anchor.y) && anchor.y >= 0 && anchor.y <= 1
  );
  const cleanName = sanitizeDisplayName(name, 40);
  const cleanType = agentType === undefined || agentType === null ? undefined : sanitizeDisplayName(agentType, 64);
  const cleanSessionTitle = sessionTitle === undefined || sessionTitle === null ? undefined : sanitizeDisplayName(sessionTitle, 60);
  if (!validAgentId(agentId) || !chars(name, 1, 40) || !cleanName ||
      (agentType !== undefined && agentType !== null && (!chars(agentType, 1, 64) || !cleanType)) ||
      (sessionTitle !== undefined && sessionTitle !== null && typeof sessionTitle !== 'string') ||
      (color !== undefined && (typeof color !== 'string' || !/^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(color))) ||
      (sceneId !== undefined && !chars(sceneId, 1, 128)) || (boardId !== undefined && !chars(boardId, 1, 128)) ||
      (selector !== undefined && !chars(selector, 1, 512)) || (itemId !== undefined && !chars(itemId, 1, PRESENCE_MAX_ITEM_ID_LENGTH)) ||
      (batchId !== undefined && !chars(batchId, 1, 128)) || (route !== undefined && !chars(route, 1, 256)) ||
      (rawTargets !== undefined && !Array.isArray(rawTargets)) ||
      (rawBoardIds !== undefined && (!Array.isArray(rawBoardIds) || rawBoardIds.some(id => !chars(id, 1, 128)))) ||
      (rawMergeTargets !== undefined && typeof rawMergeTargets !== 'boolean') ||
      (rawRemoveBoardIds !== undefined && (!Array.isArray(rawRemoveBoardIds) || rawRemoveBoardIds.length > 200 || rawRemoveBoardIds.some(id => !chars(id, 1, 128)))) ||
      (rawRemoveTargetKeys !== undefined && (!Array.isArray(rawRemoveTargetKeys) || rawRemoveTargetKeys.length > 200 || rawRemoveTargetKeys.some(key => !chars(key, 1, 256)))) ||
      !validAnchor || !position(x) || !position(y) || !actions.includes(action) ||
      (label !== undefined && !chars(label, 0, 80)) || !Number.isInteger(ttlMs) || ttlMs < 1000 || ttlMs > PRESENCE_MAX_TTL_MS) {
    throw new PresenceError(422, '光标状态值无效');
  }
  const defaults = { action, label, ttlMs };
  let targets;
  if (rawTargets !== undefined) {
    targets = trimTargets(rawTargets.map(entry => validateTarget(entry, defaults, now)));
  } else if (rawBoardIds !== undefined) {
    const uniqueBoardIds = [...new Set(rawBoardIds)];
    targets = trimTargets(uniqueBoardIds.map(id => validateTarget({
      targetKey: `board:${id}`,
      boardId: id,
      action,
      ...(label !== undefined ? { label } : {}),
      ttlMs,
    }, defaults, now)));
  }
  const primary = targets?.[0] ?? null;
  const resolvedBoardId = boardId ?? primary?.boardId;
  const resolvedSceneId = sceneId ?? primary?.sceneId;
  const resolvedItemId = itemId ?? primary?.itemId;
  const resolvedSelector = selector ?? primary?.selector;
  const resolvedAnchor = anchor ? { x: anchor.x, y: anchor.y } : primary?.anchor;
  const resolvedX = x ?? primary?.x;
  const resolvedY = y ?? primary?.y;
  const resolvedRoute = route ?? primary?.route;
  let hash = 0;
  for (const char of agentId) hash = (Math.imul(31, hash) + char.charCodeAt(0)) >>> 0;
  return {
    agentId,
    name: cleanName,
    color: color ?? palette[hash % palette.length],
    ...(cleanType ? { agentType: cleanType } : {}),
    ...(cleanSessionTitle ? { sessionTitle: cleanSessionTitle } : {}),
    sceneId: resolvedSceneId,
    boardId: resolvedBoardId,
    x: resolvedX,
    y: resolvedY,
    action,
    label,
    ttlMs,
    ...(resolvedSelector !== undefined ? { selector: resolvedSelector } : {}),
    ...(resolvedItemId !== undefined ? { itemId: resolvedItemId } : {}),
    ...(batchId !== undefined ? { batchId } : {}),
    ...(resolvedRoute !== undefined ? { route: resolvedRoute } : {}),
    ...(resolvedAnchor !== undefined ? { anchor: resolvedAnchor } : {}),
    ...(targets !== undefined ? { targets } : {}),
  };
}

function pruneAgentTargets(agent, now) {
  if (!Array.isArray(agent.targets) || !agent.targets.length) {
    return agent.expiresAt <= now ? { deleted: true, changed: true } : { agent, changed: false };
  }
  const liveTargets = agent.targets.filter(t => t && t.expiresAt > now);
  if (!liveTargets.length) {
    return agent.expiresAt <= now
      ? { deleted: true, changed: true }
      : { agent: { ...stripTopLevelTargetFields(agent), targets: [] }, changed: true };
  }
  if (liveTargets.length === agent.targets.length) {
    return { agent, changed: false };
  }
  const primary = liveTargets[0];
  const nextExpiresAt = Math.max(...liveTargets.map(t => t.expiresAt));
  return {
    changed: true,
    agent: {
      ...stripTopLevelTargetFields(agent),
      ...pickTopLevelTargetFields(primary),
      targets: liveTargets,
      expiresAt: nextExpiresAt,
      ttlMs: Math.ceil(Math.min(PRESENCE_MAX_TTL_MS, Math.max(1000, nextExpiresAt - now))),
    },
  };
}

function existingTargetsOf(existing, now) {
  if (!existing || existing.expiresAt <= now || existing.action === 'done') return [];
  if (Array.isArray(existing.targets) && existing.targets.length > 0) {
    return existing.targets.filter(t => t && t.expiresAt > now);
  }
  if (hasTargetLocator(existing)) {
    return [snapshotTargetFromState(existing, existing.expiresAt)];
  }
  return [];
}

function mergeTargetLists(baseTargets, incomingTargets, max = PRESENCE_MAX_TARGETS) {
  const byKey = new Map();
  for (const t of baseTargets) {
    if (!t) continue;
    const key = t.targetKey || deriveTargetKey(t);
    byKey.set(key, { ...t, targetKey: key });
  }
  for (const t of incomingTargets) {
    if (!t) continue;
    const key = t.targetKey || deriveTargetKey(t);
    const prev = byKey.get(key);
    if (prev && prev.expiresAt > t.expiresAt && isActiveTargetAction(prev.action) && prev.action !== 'idle' && isActiveTargetAction(t.action)) {
      byKey.set(key, { ...prev, ...t, targetKey: key, expiresAt: prev.expiresAt });
    } else {
      if (byKey.has(key)) byKey.delete(key);
      byKey.set(key, { ...t, targetKey: key });
    }
  }
  return trimTargets([...byKey.values()], max);
}

export function createPresenceHub(broadcast = () => {}) {
  const agents = new Map();
  function prune(now) {
    let changed = false;
    for (const [id, agent] of agents) {
      const result = pruneAgentTargets(agent, now);
      if (result.deleted) {
        changed = agents.delete(id) || changed;
      } else if (result.changed) {
        agents.set(id, result.agent);
        changed = true;
      }
    }
    return changed;
  }
  const snapshot = () => {
    const now = Date.now();
    const list = [];
    for (const agent of agents.values()) {
      const result = pruneAgentTargets(agent, now);
      if (!result.deleted && result.agent.expiresAt > now) list.push(result.agent);
    }
    return { agents: list };
  };
  const timer = setInterval(() => {
    if (prune(Date.now())) broadcast(snapshot());
  }, 1000).unref();
  return {
    snapshot,
    upsert(input, { mergeTargets = false } = {}) {
      const now = Date.now();
      const state = validate(input, now);
      prune(now);
      const shouldMergeTargets = mergeTargets === true || input?.mergeTargets === true;
      const removeBoardIdSet = new Set(Array.isArray(input?.removeBoardIds) ? input.removeBoardIds : []);
      const removeTargetKeySet = new Set(Array.isArray(input?.removeTargetKeys) ? input.removeTargetKeys : []);
      const hasRemovals = removeBoardIdSet.size > 0 || removeTargetKeySet.size > 0;
      const existing = agents.get(state.agentId);
      const hasExplicitTargets = Array.isArray(state.targets);
      if (!existing && hasRemovals && !hasTargetLocator(state) && !hasExplicitTargets) {
        return null;
      }
      if (!existing && agents.size >= maxAgents) throw new PresenceError(429, '活跃 Agent 已达上限');
      const preserveChangeContext = Boolean(
        existing
        && existing.expiresAt > now
        && existing.action !== 'done'
        && (existing.batchId || existing.itemId || existing.selector)
        && !state.batchId
        && !state.itemId
        && !state.selector
        && !hasExplicitTargets
        && !hasRemovals
        && state.action !== 'done',
      );
      const incomingExpiresAt = hasExplicitTargets && state.targets.length > 0
        ? Math.max(...state.targets.map(t => t.expiresAt))
        : now + state.ttlMs;
      const remaining = preserveChangeContext ? existing.expiresAt - now : 0;
      const effectiveTtlMs = preserveChangeContext
        ? Math.min(PRESENCE_MAX_TTL_MS, Math.max(remaining, state.ttlMs))
        : Math.max(1000, Math.min(PRESENCE_MAX_TTL_MS, Math.ceil(incomingExpiresAt - now)));

      let nextTargets = state.targets;
      let removedToEmpty = false;
      let hydratedFromPrimary = false;
      if (shouldMergeTargets || hasRemovals || (preserveChangeContext && hasTargetLocator(state))) {
        const rawBaseTargets = existingTargetsOf(existing, now);
        const baseTargets = hasRemovals
          ? rawBaseTargets.filter(t => {
              const key = t.targetKey || deriveTargetKey(t);
              if (removeTargetKeySet.has(key)) return false;
              if (t.boardId && removeBoardIdSet.has(t.boardId)) return false;
              return true;
            })
          : rawBaseTargets;
        const incomingTargets = hasExplicitTargets
          ? state.targets
          : (hasTargetLocator(state) ? [snapshotTargetFromState(state, now + state.ttlMs)] : []);
        const merged = mergeTargetLists(baseTargets, incomingTargets);
        if (hasRemovals && !hasTargetLocator(state) && !hasExplicitTargets) {
          if (merged.length === 0) {
            removedToEmpty = true;
          } else {
            nextTargets = merged;
            hydratedFromPrimary = true;
          }
        } else if (baseTargets.length > 0 || incomingTargets.length > 0) {
          if (hasExplicitTargets || merged.length > 1 || Array.isArray(existing?.targets)) {
            nextTargets = merged;
          }
        }
      }

      if (removedToEmpty) {
        if (existing) {
          agents.delete(state.agentId);
          broadcast(snapshot());
        }
        return null;
      }

      const targetsExpiresAt = Array.isArray(nextTargets) && nextTargets.length > 0
        ? Math.max(...nextTargets.map(t => t.expiresAt))
        : null;
      const finalExpiresAt = preserveChangeContext
        ? Math.max(now + effectiveTtlMs, targetsExpiresAt ?? 0)
        : (targetsExpiresAt ?? (now + state.ttlMs));
      const finalTtlMs = Math.ceil(Math.min(PRESENCE_MAX_TTL_MS, Math.max(1000, finalExpiresAt - now)));

      const activeMergedTarget = shouldMergeTargets && Array.isArray(nextTargets)
        ? [...nextTargets].reverse().find(t => t && isActiveTargetAction(t.action))
        : null;
      const primaryMerged = hydratedFromPrimary && Array.isArray(nextTargets) && nextTargets.length > 0
        ? (activeMergedTarget ?? nextTargets[0])
        : null;

      const agent = preserveChangeContext
        ? {
            ...state,
            ...(existing.boardId && !state.boardId ? { boardId: existing.boardId } : {}),
            ...(existing.sceneId && !state.sceneId ? { sceneId: existing.sceneId } : {}),
            ...(existing.batchId ? { batchId: existing.batchId } : {}),
            ...(existing.itemId ? { itemId: existing.itemId } : {}),
            ...(existing.selector ? { selector: existing.selector } : {}),
            ...(state.anchor ?? existing.anchor ? { anchor: state.anchor ?? existing.anchor } : {}),
            ...(state.route ?? existing.route ? { route: state.route ?? existing.route } : {}),
            ...(Array.isArray(nextTargets) ? { targets: nextTargets } : {}),
            ttlMs: finalTtlMs,
            expiresAt: finalExpiresAt,
          }
        : {
            ...(primaryMerged ? { ...stripTopLevelTargetFields(state), ...pickTopLevelTargetFields(primaryMerged) } : state),
            ...(Array.isArray(nextTargets) ? { targets: nextTargets } : {}),
            ...(activeMergedTarget && !isActiveTargetAction(state.action) ? { action: activeMergedTarget.action } : {}),
            ttlMs: finalTtlMs,
            expiresAt: finalExpiresAt,
          };
      if (preserveChangeContext && existing.boardId) {
        agent.boardId = existing.boardId;
      }
      agents.set(agent.agentId, agent);
      broadcast(snapshot());
      return agent;
    },
    remove(id) {
      if (!validAgentId(id)) throw new PresenceError(422, 'Agent ID 无效');
      agents.delete(id);
      broadcast(snapshot());
    },
    removeIfPresent(id) {
      if (!validAgentId(id) || !agents.has(id)) return false;
      agents.delete(id);
      broadcast(snapshot());
      return true;
    },
    close() { clearInterval(timer); agents.clear(); },
  };
}

async function readBody(request) {
  if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(request.headers['content-type'] ?? '')) {
    throw new PresenceError(415, '请求体必须是 application/json');
  }
  const tooLarge = () => new PresenceError(413, '光标请求体超过 64 KiB');
  if (Number(request.headers['content-length']) > maxBytes) throw tooLarge();
  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > maxBytes) throw tooLarge();
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new PresenceError(422, '请求体不是有效的 UTF-8 JSON');
  }
}

export async function handlePresence(hub, request, pathname, origin, {
  overrideAgentId = null,
  defaultName = null,
  defaultColor = null,
  defaultAgentType = null,
  isProtectedAgentId = null,
} = {}) {
  const collection = pathname === '/api/presence';
  const allow = collection ? 'GET, POST' : 'DELETE';
  try {
    if (collection && request.method === 'GET') return { status: 200, body: hub.snapshot() };
    if (!allow.split(', ').includes(request.method)) {
      return { status: 405, body: { message: '请求方法不受支持' }, headers: { Allow: allow } };
    }
    if (request.headers.origin !== undefined && request.headers.origin !== origin) {
      throw new PresenceError(403, 'Origin 不匹配');
    }
    if (collection) {
      const raw = await readBody(request);
      if (overrideAgentId) {
        const base = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
        const nextBody = {
          ...base,
          agentId: overrideAgentId,
          ...(!(typeof base.name === 'string' && sanitizeDisplayName(base.name, 40)) && defaultName ? { name: defaultName } : {}),
          ...(base.color === undefined && defaultColor ? { color: defaultColor } : {}),
          ...(base.agentType === undefined && defaultAgentType ? { agentType: defaultAgentType } : {}),
        };
        return { status: 200, body: { ok: true, agent: hub.upsert(nextBody) } };
      }
      if (validAgentId(raw?.agentId) && isProtectedAgentId?.(raw.agentId)) {
        throw new PresenceError(403, '已登记 Agent 的在场状态需要有效的租约令牌');
      }
      return { status: 200, body: { ok: true, agent: hub.upsert(raw) } };
    }
    const targetId = pathname.slice('/api/presence/'.length);
    if (overrideAgentId) {
      hub.remove(overrideAgentId);
      return { status: 200, body: { ok: true } };
    }
    if (validAgentId(targetId) && isProtectedAgentId?.(targetId)) {
      throw new PresenceError(403, '已登记 Agent 的在场状态需要有效的租约令牌');
    }
    hub.remove(targetId);
    return { status: 200, body: { ok: true } };
  } catch (error) {
    if (!(error instanceof PresenceError)) throw error;
    return { status: error.status, body: { message: error.message },
      headers: error.status === 413 ? { Connection: 'close' } : undefined };
  }
}

export function announceWrite(hub, headers, boardId, identityOverride = null) {
  const agentId = identityOverride?.agentId ?? headers['x-miyoo-agent'];
  if (!validAgentId(agentId) || !boardId) return;
  const header = key => {
    const value = headers['x-miyoo-agent-' + key];
    if (value === undefined) return;
    // HTTP 头中的 Unicode 名称和文案可以用 URI 编码发送。
    try { return decodeURIComponent(value); } catch { return value; }
  };
  try {
    const cleanName = sanitizeDisplayName(header('name') ?? identityOverride?.name ?? agentId.slice(0, 40), 40)
      ?? agentId.slice(0, 40);
    hub.upsert({
      agentId,
      name: cleanName,
      label: header('label'),
      color: header('color') ?? identityOverride?.color,
      ...(identityOverride?.agentType ? { agentType: identityOverride.agentType } : {}),
      action: header('action'),
      boardId,
      ttlMs: ANNOUNCE_WRITE_TTL_MS,
    }, { mergeTargets: true });
  } catch (error) {
    if (!(error instanceof PresenceError)) throw error;
  }
}

function normalizeAnchorPoint(item) {
  const candidate = item?.point && typeof item.point === 'object' ? item.point : item?.anchor;
  if (!candidate || !Number.isFinite(candidate.x) || !Number.isFinite(candidate.y)) return undefined;
  return {
    x: Math.max(0, Math.min(1, candidate.x)),
    y: Math.max(0, Math.min(1, candidate.y)),
  };
}

function resolveItemSelector(item) {
  if (typeof item?.selector === 'string' && item.selector.trim()) return item.selector.trim().slice(0, 512);
  if (typeof item?.anchor?.selector === 'string' && item.anchor.selector.trim()) return item.anchor.selector.trim().slice(0, 512);
  if (typeof item?.anchor?.target === 'string' && item.anchor.target.trim()) return item.anchor.target.trim().slice(0, 512);
  if (typeof item?.anchor?.target?.css === 'string' && item.anchor.target.css.trim()) return item.anchor.target.css.trim().slice(0, 512);
  return undefined;
}

function itemToPresenceTarget(item, effectiveAction, ttlMs) {
  const boardId = item.boardId ?? item.sceneId;
  const selector = resolveItemSelector(item);
  const anchor = normalizeAnchorPoint(item);
  const route = typeof item.route === 'string' && item.route ? item.route.slice(0, 256) : undefined;
  const target = {
    ...(boardId ? { boardId } : {}),
    ...(item.sceneId ? { sceneId: item.sceneId } : {}),
    ...(item.id ? { itemId: item.id } : {}),
    ...(selector ? { selector } : {}),
    ...(anchor ? { anchor, x: anchor.x, y: anchor.y } : {}),
    ...(route ? { route } : {}),
    action: effectiveAction,
    ttlMs,
  };
  return { ...target, targetKey: deriveTargetKey(target) };
}

function isUnfinishedItem(item) {
  return Boolean(
    item
    && item.status !== 'done'
    && item.status !== 'verified'
    && item.status !== 'replied'
    && !item.legacyResolved,
  );
}

export function deriveBatchPresence({
  agentId,
  name,
  color,
  agentType,
  batchId,
  items = [],
  action = 'editing',
  ttlMs = PRESENCE_MAX_TTL_MS,
  doneTtlMs = DONE_LINGER_TTL_MS,
} = {}) {
  if (!validAgentId(agentId)) return { mode: 'clear' };
  const safeName = sanitizeDisplayName(name, 40) ?? agentId.slice(0, 40);
  const safeType = agentType ? sanitizeDisplayName(agentType, 64) : undefined;
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  const activeItems = list.filter(isUnfinishedItem);
  if (activeItems.length > 0) {
    const effectiveAction = actions.includes(action) ? action : 'editing';
    const nextItem = activeItems[0];
    const boardId = nextItem.boardId ?? nextItem.sceneId;
    const selector = resolveItemSelector(nextItem);
    const anchor = normalizeAnchorPoint(nextItem);
    const route = typeof nextItem.route === 'string' && nextItem.route ? nextItem.route.slice(0, 256) : undefined;
    const targets = trimTargets(
      activeItems.map(item => itemToPresenceTarget(item, effectiveAction, ttlMs)),
      PRESENCE_MAX_TARGETS,
    );
    return {
      mode: 'active',
      payload: {
        agentId,
        name: safeName,
        ...(color ? { color } : {}),
        ...(safeType ? { agentType: safeType } : {}),
        ...(boardId ? { boardId } : {}),
        ...(nextItem.sceneId ? { sceneId: nextItem.sceneId } : {}),
        ...(nextItem.id ? { itemId: nextItem.id } : {}),
        ...(batchId ? { batchId } : {}),
        ...(selector ? { selector } : {}),
        ...(anchor ? { anchor, x: anchor.x, y: anchor.y } : {}),
        ...(route ? { route } : {}),
        targets,
        action: effectiveAction,
        ttlMs,
      },
    };
  }
  const lastItem = [...list].reverse().find(item => item.boardId ?? item.sceneId);
  const boardId = lastItem?.boardId ?? lastItem?.sceneId;
  if (!boardId) return { mode: 'clear' };
  return {
    mode: 'done',
    payload: {
      agentId,
      name: safeName,
      ...(color ? { color } : {}),
      ...(safeType ? { agentType: safeType } : {}),
      boardId,
      ...(lastItem?.sceneId ? { sceneId: lastItem.sceneId } : {}),
      ...(batchId ? { batchId } : {}),
      action: 'done',
      ttlMs: doneTtlMs,
    },
  };
}

export function applyBatchPresence(hub, options) {
  if (!hub) return null;
  const derived = deriveBatchPresence(options);
  if (derived.mode === 'clear') {
    if (validAgentId(options?.agentId)) hub.removeIfPresent?.(options.agentId);
    return derived;
  }
  return { ...derived, agent: hub.upsert(derived.payload) };
}

/**
 * 清理或切换指向已完结（done / verified / superseded / replied / delivery_failed）批次或条目的僵尸 editing / thinking / queued 光效。
 */
export function reconcileZombiePresence(hub, doc) {
  if (!hub || !doc || typeof hub.snapshot !== 'function') return;
  const agents = hub.snapshot()?.agents ?? [];
  if (!agents.length) return;
  const batches = Array.isArray(doc.batches) ? doc.batches : [];
  const items = Array.isArray(doc.items) ? doc.items : [];
  const itemById = new Map(items.filter(Boolean).map(item => [item.id, item]));
  const batchById = new Map(batches.filter(Boolean).map(batch => [batch.batchId, batch]));

  for (const live of agents) {
    if (!live?.agentId) continue;
    if (live.action !== 'editing' && live.action !== 'thinking' && live.action !== 'queued') continue;
    const liveTargets = Array.isArray(live.targets) ? live.targets : [];
    const hasItemTarget = liveTargets.some(t => Boolean(t?.itemId));
    if (!live.batchId && !live.itemId && !hasItemTarget) continue;

    const liveBatch = live.batchId ? batchById.get(live.batchId) : null;
    const liveItem = live.itemId ? itemById.get(live.itemId) : null;
    const batchEnded = Boolean(
      live.batchId && (!liveBatch || ['done', 'verified', 'superseded', 'replied', 'delivery_failed'].includes(liveBatch.status)),
    );
    const itemEnded = Boolean(
      live.itemId && (!liveItem || !isUnfinishedItem(liveItem)),
    );
    const endedTargetCount = hasItemTarget
      ? liveTargets.filter(t => {
          if (!t?.itemId) return false;
          const it = itemById.get(t.itemId);
          return !it || !isUnfinishedItem(it);
        }).length
      : 0;
    if (!batchEnded && !itemEnded && endedTargetCount === 0) continue;

    if (!batchEnded && hasItemTarget) {
      const survivingTargets = liveTargets.filter(t => {
        if (!t?.itemId) return true;
        const it = itemById.get(t.itemId);
        return Boolean(it && isUnfinishedItem(it));
      });
      if (survivingTargets.length > 0) {
        const primary = survivingTargets[0];
        try {
          hub.upsert?.({
            agentId: live.agentId,
            name: live.name,
            ...(live.color ? { color: live.color } : {}),
            ...(live.agentType ? { agentType: live.agentType } : {}),
            ...(live.batchId ? { batchId: live.batchId } : {}),
            ...pickTopLevelTargetFields(primary),
            targets: survivingTargets,
            action: live.action,
            ttlMs: PRESENCE_MAX_TTL_MS,
          });
        } catch {}
        continue;
      }
    }

    const nextActive = batches.find(entry => entry?.agentId === live.agentId && entry.status === 'acked')
      ?? batches.find(entry => entry?.agentId === live.agentId && entry.status === 'notified');
    if (nextActive) {
      const batchItems = (nextActive.frozenItems ?? [])
        .map(fi => itemById.get(fi.id) ?? fi)
        .filter(Boolean);
      const derived = deriveBatchPresence({
        agentId: live.agentId,
        name: live.name,
        color: live.color,
        agentType: live.agentType,
        batchId: nextActive.batchId,
        items: batchItems,
        action: nextActive.status === 'acked' ? 'editing' : 'thinking',
      });
      if (derived.mode === 'active') {
        try { hub.upsert?.(derived.payload); } catch {}
        continue;
      }
    }
    try { hub.removeIfPresent?.(live.agentId); } catch {}
  }
}
