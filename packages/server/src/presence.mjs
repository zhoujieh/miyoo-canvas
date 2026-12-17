export const PRESENCE_MAX_TTL_MS = 600_000;
export const ANNOUNCE_WRITE_TTL_MS = 30_000;
export const DONE_LINGER_TTL_MS = 2_500;
const maxAgents = 32;
const maxBytes = 16 * 1024;
const palette = ['#7c3aed', '#0369a1', '#047857', '#be185d', '#b45309', '#4338ca', '#b91c1c', '#0e7490'];
const actions = ['thinking', 'generating', 'editing', 'reviewing', 'queued', 'done', 'idle'];
const fields = [
  'agentId', 'name', 'color', 'agentType', 'sessionTitle', 'sceneId', 'boardId',
  'x', 'y', 'action', 'label', 'ttlMs',
  'selector', 'itemId', 'batchId', 'route', 'anchor',
];
const chars = (value, min, max) => typeof value === 'string' && [...value].length >= min && [...value].length <= max;
export const validAgentId = value => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(value);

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

function validate(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !fields.includes(key))) {
    throw new PresenceError(422, '光标状态字段无效');
  }
  const {
    agentId, name, color, agentType, sessionTitle, sceneId, boardId, x, y,
    action = 'editing', label, ttlMs = 12000,
    selector, itemId, batchId, route, anchor,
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
      (selector !== undefined && !chars(selector, 1, 512)) || (itemId !== undefined && !chars(itemId, 1, 128)) ||
      (batchId !== undefined && !chars(batchId, 1, 128)) || (route !== undefined && !chars(route, 1, 256)) ||
      !validAnchor || !position(x) || !position(y) || !actions.includes(action) ||
      (label !== undefined && !chars(label, 0, 80)) || !Number.isInteger(ttlMs) || ttlMs < 1000 || ttlMs > PRESENCE_MAX_TTL_MS) {
    throw new PresenceError(422, '光标状态值无效');
  }
  let hash = 0;
  for (const char of agentId) hash = (Math.imul(31, hash) + char.charCodeAt(0)) >>> 0;
  return {
    agentId,
    name: cleanName,
    color: color ?? palette[hash % palette.length],
    ...(cleanType ? { agentType: cleanType } : {}),
    ...(cleanSessionTitle ? { sessionTitle: cleanSessionTitle } : {}),
    sceneId,
    boardId,
    x,
    y,
    action,
    label,
    ttlMs,
    ...(selector !== undefined ? { selector } : {}),
    ...(itemId !== undefined ? { itemId } : {}),
    ...(batchId !== undefined ? { batchId } : {}),
    ...(route !== undefined ? { route } : {}),
    ...(anchor !== undefined ? { anchor: { x: anchor.x, y: anchor.y } } : {}),
  };
}

export function createPresenceHub(broadcast = () => {}) {
  const agents = new Map();
  function prune(now) {
    let changed = false;
    for (const [id, agent] of agents) {
      if (agent.expiresAt <= now) changed = agents.delete(id) || changed;
    }
    return changed;
  }
  const snapshot = () => ({ agents: [...agents.values()].filter(agent => agent.expiresAt > Date.now()) });
  const timer = setInterval(() => {
    if (prune(Date.now())) broadcast(snapshot());
  }, 1000).unref();
  return {
    snapshot,
    upsert(input) {
      const state = validate(input);
      const now = Date.now();
      prune(now);
      const existing = agents.get(state.agentId);
      if (!existing && agents.size >= maxAgents) throw new PresenceError(429, '活跃 Agent 已达上限');
      const preserveChangeContext = Boolean(
        existing
        && existing.expiresAt > now
        && existing.action !== 'done'
        && (existing.batchId || existing.itemId || existing.selector)
        && !state.batchId
        && !state.itemId
        && !state.selector
        && state.action !== 'done',
      );
      const remaining = preserveChangeContext ? existing.expiresAt - now : 0;
      const effectiveTtlMs = preserveChangeContext
        ? Math.min(PRESENCE_MAX_TTL_MS, Math.max(remaining, state.ttlMs))
        : state.ttlMs;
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
            ttlMs: Math.ceil(effectiveTtlMs),
            expiresAt: now + effectiveTtlMs,
          }
        : { ...state, expiresAt: now + state.ttlMs };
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
  const tooLarge = () => new PresenceError(413, '光标请求体超过 16 KiB');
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
    });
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
  const nextItem = list.find(item => item.status !== 'done' && item.status !== 'verified' && item.status !== 'replied' && !item.legacyResolved);
  if (nextItem) {
    const boardId = nextItem.boardId ?? nextItem.sceneId;
    const selector = resolveItemSelector(nextItem);
    const anchor = normalizeAnchorPoint(nextItem);
    const route = typeof nextItem.route === 'string' && nextItem.route ? nextItem.route.slice(0, 256) : undefined;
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
        action: actions.includes(action) ? action : 'editing',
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
    if (!live.batchId && !live.itemId) continue;

    const liveBatch = live.batchId ? batchById.get(live.batchId) : null;
    const liveItem = live.itemId ? itemById.get(live.itemId) : null;
    const batchEnded = Boolean(
      live.batchId && (!liveBatch || ['done', 'verified', 'superseded', 'replied', 'delivery_failed'].includes(liveBatch.status)),
    );
    const itemEnded = Boolean(
      live.itemId && (!liveItem || liveItem.status === 'done' || liveItem.status === 'verified' || liveItem.status === 'replied' || liveItem.legacyResolved),
    );
    if (!batchEnded && !itemEnded) continue;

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
