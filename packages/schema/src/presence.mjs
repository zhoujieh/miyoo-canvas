// @ts-check
export const PRESENCE_MAX_TTL_MS = 600_000;
export const ANNOUNCE_WRITE_TTL_MS = 30_000;
export const BUILDING_LEASE_TTL_MS = 180_000;
export const BUILDING_LEASE_MAX_AGE_MS = 20 * 60_000;
export const DONE_LINGER_TTL_MS = 2_500;
export const PRESENCE_MAX_TARGETS = 20;
export const PRESENCE_ACTIONS = ['thinking', 'generating', 'editing', 'reviewing', 'queued', 'done', 'idle'];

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

/** @param {unknown} value @param {number} [maxLen] @returns {string | null} */
export function sanitizeDisplayName(value, maxLen = 40) {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/\p{C}+/gu, ' ').trim().replace(/\s+/g, ' ');
  if (!cleaned) return null;
  return [...cleaned].slice(0, maxLen).join('');
}

/** @param {any} item */
function normalizeAnchorPoint(item) {
  const candidate = item?.point && typeof item.point === 'object' ? item.point : item?.anchor;
  if (!candidate || !Number.isFinite(candidate.x) || !Number.isFinite(candidate.y)) return undefined;
  return {
    x: Math.max(0, Math.min(1, candidate.x)),
    y: Math.max(0, Math.min(1, candidate.y)),
  };
}

/** @param {any} item */
function resolveItemSelector(item) {
  if (typeof item?.selector === 'string' && item.selector.trim()) return item.selector.trim().slice(0, 512);
  if (typeof item?.anchor?.selector === 'string' && item.anchor.selector.trim()) return item.anchor.selector.trim().slice(0, 512);
  if (typeof item?.anchor?.target === 'string' && item.anchor.target.trim()) return item.anchor.target.trim().slice(0, 512);
  if (typeof item?.anchor?.target?.css === 'string' && item.anchor.target.css.trim()) return item.anchor.target.css.trim().slice(0, 512);
  return undefined;
}

/**
 * @param {any} item
 * @param {string} effectiveAction
 * @param {number} ttlMs
 */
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

/** @param {any} item */
export function isUnfinishedPresenceItem(item) {
  return Boolean(
    item
    && item.status !== 'done'
    && item.status !== 'verified'
    && item.status !== 'replied'
    && !item.legacyResolved,
  );
}

/**
 * @param {Record<string, any>} [params]
 * @returns {{ mode: 'clear' } | { mode: 'active', payload: any } | { mode: 'done', payload: any }}
 */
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
  const activeItems = list.filter(isUnfinishedPresenceItem);
  if (activeItems.length > 0) {
    const effectiveAction = PRESENCE_ACTIONS.includes(action) ? action : 'editing';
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
