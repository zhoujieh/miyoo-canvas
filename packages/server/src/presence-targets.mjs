// @ts-check
export const PRESENCE_MAX_TTL_MS = 600_000;
export const ANNOUNCE_WRITE_TTL_MS = 30_000;
export const BUILDING_LEASE_TTL_MS = 180_000;
export const BUILDING_LEASE_MAX_AGE_MS = 20 * 60_000;
export const DONE_LINGER_TTL_MS = 2_500;
export const PRESENCE_MAX_TARGETS = 20;
const PRESENCE_MAX_ITEM_ID_LENGTH = 2048;
const palette = ['#7c3aed', '#0369a1', '#047857', '#be185d', '#b45309', '#4338ca', '#b91c1c', '#0e7490'];
export const PRESENCE_ACTIONS = ['thinking', 'generating', 'editing', 'reviewing', 'queued', 'done', 'idle'];
const PRESENCE_SOURCES = ['explicit-mcp', 'orca-direct', 'orca-inferred'];
const fields = [
  'agentId', 'name', 'color', 'agentType', 'sessionTitle', 'sceneId', 'boardId',
  'x', 'y', 'action', 'label', 'ttlMs', 'source', 'buildingLease',
  'selector', 'itemId', 'batchId', 'route', 'anchor',
  'targets', 'boardIds', 'mergeTargets', 'removeBoardIds', 'removeTargetKeys',
];
const targetFields = [
  'targetKey', 'boardId', 'sceneId', 'itemId', 'selector',
  'anchor', 'x', 'y', 'route', 'action', 'label', 'ttlMs', 'expiresAt',
  'buildingLease', 'leaseStartedAt',
];

/** @param {unknown} value @param {number} min @param {number} max @returns {value is string} */
const chars = (value, min, max) => typeof value === 'string' && [...value].length >= min && [...value].length <= max;
/** @param {unknown} value @returns {value is string} */
export const validAgentId = value => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(value);

/** @param {string} value @returns {string} */
function hashString(value) {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
  }
  return (hash >>> 0).toString(36);
}

/** @param {Record<string, any>} [target] @returns {string} */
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

/** @param {unknown} action @returns {boolean} */
export function isActiveTargetAction(action) {
  return action !== 'done' && action !== 'idle';
}

/** @param {any[]} list @param {number} [max] @returns {any[]} */
export function trimTargets(list, max = PRESENCE_MAX_TARGETS) {
  /** @type {Map<string, any>} */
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

/** @param {Record<string, any>} agent */
export function stripTopLevelTargetFields(agent) {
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

/** @param {Record<string, any>} target */
export function pickTopLevelTargetFields(target) {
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

/**
 * @param {Record<string, any>} state
 * @param {number} expiresAt
 * @param {number} [now]
 */
export function snapshotTargetFromState(state, expiresAt, now = Date.now()) {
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
    ...(state.buildingLease === true ? { buildingLease: true, leaseStartedAt: state.leaseStartedAt ?? now } : {}),
    expiresAt,
  };
}

/** @param {any} state @returns {boolean} */
export function hasTargetLocator(state) {
  return Boolean(
    state?.boardId !== undefined
    || state?.sceneId !== undefined
    || state?.itemId !== undefined
    || state?.selector !== undefined
    || (Number.isFinite(state?.x) && Number.isFinite(state?.y)),
  );
}

/** @param {unknown} value @param {number} [maxLen] @returns {string | null} */
export function sanitizeDisplayName(value, maxLen = 40) {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/\p{C}+/gu, ' ').trim().replace(/\s+/g, ' ');
  if (!cleaned) return null;
  return [...cleaned].slice(0, maxLen).join('');
}

export class PresenceError extends Error {
  /** @param {number} status @param {string} message */
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * @param {any} input
 * @param {{ action: string, label: any, ttlMs: number }} defaults
 * @param {number} now
 */
export function validateTarget(input, defaults, now) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !targetFields.includes(key))) {
    throw new PresenceError(422, '光标目标字段无效');
  }
  const {
    targetKey, sceneId, boardId, x, y,
    action = defaults.action, label = defaults.label, ttlMs = defaults.ttlMs,
    expiresAt: rawExpiresAt,
    buildingLease,
    leaseStartedAt: rawLeaseStartedAt,
    selector, itemId, route, anchor,
  } = input;
  /** @param {unknown} value */
  const position = value => value === undefined || (Number.isFinite(value) && (!boardId || (/** @type {number} */ (value) >= 0 && /** @type {number} */ (value) <= 1)));
  const validAnchor = anchor === undefined || (
    Boolean(anchor) && typeof anchor === 'object' && !Array.isArray(anchor)
    && Number.isFinite(anchor.x) && anchor.x >= 0 && anchor.x <= 1
    && Number.isFinite(anchor.y) && anchor.y >= 0 && anchor.y <= 1
  );
  if ((targetKey !== undefined && !chars(targetKey, 1, 256)) ||
      (sceneId !== undefined && !chars(sceneId, 1, 128)) || (boardId !== undefined && !chars(boardId, 1, 128)) ||
      (selector !== undefined && !chars(selector, 1, 512)) || (itemId !== undefined && !chars(itemId, 1, PRESENCE_MAX_ITEM_ID_LENGTH)) ||
      (route !== undefined && !chars(route, 1, 256)) ||
      (buildingLease !== undefined && typeof buildingLease !== 'boolean') ||
      (rawLeaseStartedAt !== undefined && (!Number.isFinite(rawLeaseStartedAt) || rawLeaseStartedAt <= 0)) ||
      !validAnchor || !position(x) || !position(y) || !PRESENCE_ACTIONS.includes(action) ||
      (label !== undefined && !chars(label, 0, 80)) ||
      (rawExpiresAt !== undefined && (!Number.isFinite(rawExpiresAt) || rawExpiresAt <= 0)) ||
      !Number.isInteger(ttlMs) || ttlMs < 1000 || ttlMs > PRESENCE_MAX_TTL_MS) {
    throw new PresenceError(422, '光标目标值无效');
  }
  const expiresAt = rawExpiresAt !== undefined
    ? Math.min(now + PRESENCE_MAX_TTL_MS, Math.max(now + 1000, Math.round(rawExpiresAt)))
    : now + ttlMs;
  const isLease = buildingLease === true && isActiveTargetAction(action);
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
    ...(isLease ? { buildingLease: true, leaseStartedAt: rawLeaseStartedAt ?? now } : {}),
    expiresAt,
  };
  return { ...resolved, targetKey: deriveTargetKey(resolved) };
}

/**
 * @param {any} input
 * @param {number} [now]
 * @returns {Record<string, any>}
 */
export function validatePresenceInput(input, now = Date.now()) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !fields.includes(key))) {
    throw new PresenceError(422, '光标状态字段无效');
  }
  const {
    agentId, name, color, agentType, sessionTitle, sceneId, boardId, x, y,
    action = 'editing', label, ttlMs = 12000, source, buildingLease,
    selector, itemId, batchId, route, anchor,
    targets: rawTargets, boardIds: rawBoardIds,
    mergeTargets: rawMergeTargets,
    removeBoardIds: rawRemoveBoardIds,
    removeTargetKeys: rawRemoveTargetKeys,
  } = input;
  /** @param {unknown} value */
  const position = value => value === undefined || (Number.isFinite(value) && (!boardId || (/** @type {number} */ (value) >= 0 && /** @type {number} */ (value) <= 1)));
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
      (source !== undefined && !PRESENCE_SOURCES.includes(source)) ||
      (buildingLease !== undefined && typeof buildingLease !== 'boolean') ||
      (sceneId !== undefined && !chars(sceneId, 1, 128)) || (boardId !== undefined && !chars(boardId, 1, 128)) ||
      (selector !== undefined && !chars(selector, 1, 512)) || (itemId !== undefined && !chars(itemId, 1, PRESENCE_MAX_ITEM_ID_LENGTH)) ||
      (batchId !== undefined && !chars(batchId, 1, 128)) || (route !== undefined && !chars(route, 1, 256)) ||
      (rawTargets !== undefined && !Array.isArray(rawTargets)) ||
      (rawBoardIds !== undefined && (!Array.isArray(rawBoardIds) || rawBoardIds.some(id => !chars(id, 1, 128)))) ||
      (rawMergeTargets !== undefined && typeof rawMergeTargets !== 'boolean') ||
      (rawRemoveBoardIds !== undefined && (!Array.isArray(rawRemoveBoardIds) || rawRemoveBoardIds.length > 200 || rawRemoveBoardIds.some(id => !chars(id, 1, 128)))) ||
      (rawRemoveTargetKeys !== undefined && (!Array.isArray(rawRemoveTargetKeys) || rawRemoveTargetKeys.length > 200 || rawRemoveTargetKeys.some(key => !chars(key, 1, 256)))) ||
      !validAnchor || !position(x) || !position(y) || !PRESENCE_ACTIONS.includes(action) ||
      (label !== undefined && !chars(label, 0, 80)) || !Number.isInteger(ttlMs) || ttlMs < 1000 || ttlMs > PRESENCE_MAX_TTL_MS) {
    throw new PresenceError(422, '光标状态值无效');
  }
  const defaults = { action, label, ttlMs };
  let targets;
  if (rawTargets !== undefined) {
    targets = trimTargets(rawTargets.map(/** @param {any} entry */ entry => validateTarget(entry, defaults, now)));
  } else if (rawBoardIds !== undefined) {
    const uniqueBoardIds = [...new Set(rawBoardIds)];
    targets = trimTargets(uniqueBoardIds.map(id => validateTarget({
      targetKey: `board:${id}`,
      boardId: id,
      action,
      ...(label !== undefined ? { label } : {}),
      ...(buildingLease === true ? { buildingLease: true } : {}),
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
  const isLease = buildingLease === true && isActiveTargetAction(action);
  return {
    agentId,
    name: cleanName,
    color: color ?? palette[hash % palette.length],
    ...(cleanType ? { agentType: cleanType } : {}),
    ...(cleanSessionTitle ? { sessionTitle: cleanSessionTitle } : {}),
    ...(source ? { source } : {}),
    ...(isLease ? { buildingLease: true, leaseStartedAt: now } : {}),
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

/**
 * @param {any} agent
 * @param {number} now
 * @returns {{ deleted: true, changed: true } | { deleted?: false, agent: any, changed: boolean }}
 */
export function pruneAgentTargets(agent, now) {
  if (!Array.isArray(agent.targets) || !agent.targets.length) {
    return agent.expiresAt <= now ? { deleted: true, changed: true } : { agent, changed: false };
  }
  const liveTargets = agent.targets.filter(/** @param {any} t */ t => t && t.expiresAt > now);
  if (!liveTargets.length) {
    return agent.expiresAt <= now
      ? { deleted: true, changed: true }
      : { agent: { ...stripTopLevelTargetFields(agent), targets: [] }, changed: true };
  }
  if (liveTargets.length === agent.targets.length) {
    return { agent, changed: false };
  }
  const primary = liveTargets.find(/** @param {any} t */ t => isActiveTargetAction(t.action)) ?? liveTargets[0];
  const nextExpiresAt = Math.max(...liveTargets.map(/** @param {any} t */ t => t.expiresAt));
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

/**
 * @param {any} existing
 * @param {number} now
 * @returns {any[]}
 */
export function existingTargetsOf(existing, now) {
  if (!existing || existing.expiresAt <= now || existing.action === 'done') return [];
  if (Array.isArray(existing.targets) && existing.targets.length > 0) {
    return existing.targets.filter(/** @param {any} t */ t => t && t.expiresAt > now);
  }
  if (hasTargetLocator(existing)) {
    return [snapshotTargetFromState(existing, existing.expiresAt, now)];
  }
  return [];
}

/**
 * @param {any[]} baseTargets
 * @param {any[]} incomingTargets
 * @param {number} [max]
 * @returns {any[]}
 */
export function mergeTargetLists(baseTargets, incomingTargets, max = PRESENCE_MAX_TARGETS) {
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
    const preservedLeaseStart = t.buildingLease === true && Number.isFinite(prev?.leaseStartedAt)
      ? { leaseStartedAt: prev.leaseStartedAt }
      : {};
    if (prev && prev.expiresAt > t.expiresAt && isActiveTargetAction(prev.action) && prev.action !== 'idle' && isActiveTargetAction(t.action)) {
      byKey.set(key, { ...prev, ...t, ...preservedLeaseStart, targetKey: key, expiresAt: prev.expiresAt });
    } else {
      if (byKey.has(key)) byKey.delete(key);
      byKey.set(key, { ...t, ...preservedLeaseStart, targetKey: key });
    }
  }
  return trimTargets([...byKey.values()], max);
}

/** @param {string} rawTargetId */
export function decodePresenceTargetId(rawTargetId) {
  try { return decodeURIComponent(rawTargetId); } catch { return rawTargetId; }
}

/** @param {{ targetId: any, overrideAgentId: string }} opts */
export function isDelegatedBotTarget(opts) {
  return typeof opts.targetId === 'string' && opts.targetId.startsWith('bot:') && opts.targetId !== opts.overrideAgentId;
}

/** @param {{ base: any, overrideAgentId: string, authorizeDelegatedTarget: any, defaultName?: string | null, defaultColor?: string | null, defaultAgentType?: string | null }} opts */
export async function resolvePresenceWriteBody(opts) {
  const { base, overrideAgentId, authorizeDelegatedTarget, defaultName = null, defaultColor = null, defaultAgentType = null } = opts;
  const cleanName = typeof base.name === 'string' ? sanitizeDisplayName(base.name, 40) : null;
  if (isDelegatedBotTarget({ targetId: base.agentId, overrideAgentId })) {
    const allowed = Boolean(authorizeDelegatedTarget && await authorizeDelegatedTarget(base, base.agentId));
    if (!allowed) throw new PresenceError(403, '非当前批次受托执行者，禁止写入目标 Bot 在场状态');
    return { ...base, agentId: base.agentId, ...(cleanName ? { name: cleanName } : {}) };
  }
  return {
    ...base,
    agentId: overrideAgentId,
    ...(!cleanName && defaultName ? { name: defaultName } : {}),
    ...(base.color === undefined && defaultColor ? { color: defaultColor } : {}),
    ...(base.agentType === undefined && defaultAgentType ? { agentType: defaultAgentType } : {}),
  };
}

/** @param {{ request: any, pathname: string, origin: string, targetId: string, overrideAgentId: string, authorizeDelegatedTarget: any }} opts */
export async function resolvePresenceDeleteTargetId(opts) {
  const { request, pathname, origin, targetId, overrideAgentId, authorizeDelegatedTarget } = opts;
  if (!isDelegatedBotTarget({ targetId, overrideAgentId })) return overrideAgentId;
  const batchId = new URL(request.url ?? pathname, origin).searchParams.get('batchId');
  const allowed = Boolean(authorizeDelegatedTarget && await authorizeDelegatedTarget({ agentId: targetId, batchId }, targetId));
  if (!allowed) throw new PresenceError(403, '非当前批次受托执行者，禁止清理目标 Bot 在场状态');
  return targetId;
}
