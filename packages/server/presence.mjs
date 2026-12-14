const maxAgents = 32;
const maxBytes = 16 * 1024;
const palette = ['#7c3aed', '#0369a1', '#047857', '#be185d', '#b45309', '#4338ca', '#b91c1c', '#0e7490'];
const actions = ['thinking', 'generating', 'editing', 'reviewing', 'idle'];
const fields = ['agentId', 'name', 'color', 'sceneId', 'boardId', 'x', 'y', 'action', 'label', 'ttlMs'];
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
  const { agentId, name, color, sceneId, boardId, x, y, action = 'editing', label, ttlMs = 12000 } = input;
  const position = value => value === undefined || (Number.isFinite(value) && (!boardId || value >= 0 && value <= 1));
  const cleanName = sanitizeDisplayName(name, 40);
  if (!validAgentId(agentId) || !chars(name, 1, 40) || !cleanName ||
      (color !== undefined && (typeof color !== 'string' || !/^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(color))) ||
      (sceneId !== undefined && !chars(sceneId, 1, 128)) || (boardId !== undefined && !chars(boardId, 1, 128)) ||
      !position(x) || !position(y) || !actions.includes(action) ||
      (label !== undefined && !chars(label, 0, 80)) || !Number.isInteger(ttlMs) || ttlMs < 1000 || ttlMs > 60000) {
    throw new PresenceError(422, '光标状态值无效');
  }
  let hash = 0;
  for (const char of agentId) hash = (Math.imul(31, hash) + char.charCodeAt(0)) >>> 0;
  return { agentId, name: cleanName, color: color ?? palette[hash % palette.length], sceneId, boardId, x, y, action, label, ttlMs };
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
      if (!agents.has(state.agentId) && agents.size >= maxAgents) throw new PresenceError(429, '活跃 Agent 已达上限');
      const agent = { ...state, expiresAt: now + state.ttlMs };
      agents.set(agent.agentId, agent);
      broadcast(snapshot());
      return agent;
    },
    remove(id) {
      if (!validAgentId(id)) throw new PresenceError(422, 'Agent ID 无效');
      agents.delete(id);
      broadcast(snapshot());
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
      action: header('action'),
      boardId,
      ttlMs: 6000,
    });
  } catch (error) {
    if (!(error instanceof PresenceError)) throw error;
  }
}
