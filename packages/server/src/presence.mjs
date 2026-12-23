import {
  ANNOUNCE_WRITE_TTL_MS,
  BUILDING_LEASE_MAX_AGE_MS,
  BUILDING_LEASE_TTL_MS,
  DONE_LINGER_TTL_MS,
  PRESENCE_ACTIONS,
  PRESENCE_MAX_TARGETS,
  PRESENCE_MAX_TTL_MS,
  PresenceError,
  deriveTargetKey,
  existingTargetsOf,
  hasTargetLocator,
  isActiveTargetAction,
  mergeTargetLists,
  pickTopLevelTargetFields,
  pruneAgentTargets,
  sanitizeDisplayName,
  snapshotTargetFromState,
  stripTopLevelTargetFields,
  trimTargets,
  validAgentId,
  validatePresenceInput,
} from './presence-targets.mjs';

export {
  ANNOUNCE_WRITE_TTL_MS,
  BUILDING_LEASE_MAX_AGE_MS,
  BUILDING_LEASE_TTL_MS,
  DONE_LINGER_TTL_MS,
  PRESENCE_MAX_TARGETS,
  PRESENCE_MAX_TTL_MS,
  deriveTargetKey,
  sanitizeDisplayName,
  validAgentId,
};

const maxAgents = 32;
const maxBytes = 64 * 1024;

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
  const get = id => {
    if (!validAgentId(id)) return null;
    const now = Date.now();
    const agent = agents.get(id);
    if (!agent) return null;
    const result = pruneAgentTargets(agent, now);
    if (result.deleted || result.agent.expiresAt <= now) return null;
    return result.agent;
  };
  const timer = setInterval(() => {
    if (prune(Date.now())) broadcast(snapshot());
  }, 1000).unref();

  function touchTargets(id, { ttlMs, maxLeaseAgeMs, onlyBuildingLease, now = Date.now() }) {
    if (!validAgentId(id)) return false;
    const existing = agents.get(id);
    if (!existing || existing.expiresAt <= now) return false;
    const pruned = pruneAgentTargets(existing, now);
    if (pruned.deleted || pruned.agent.expiresAt <= now) {
      agents.delete(id);
      return false;
    }
    const current = pruned.agent;
    const clampedTtl = Math.max(1000, Math.min(PRESENCE_MAX_TTL_MS, Math.round(ttlMs)));
    let renewed = false;
    if (Array.isArray(current.targets) && current.targets.length > 0) {
      const nextTargets = current.targets.map(target => {
        if (!target || !isActiveTargetAction(target.action)) return target;
        if (onlyBuildingLease && target.buildingLease !== true) return target;
        if (target.buildingLease === true) {
          const startedAt = Number.isFinite(target.leaseStartedAt) ? target.leaseStartedAt : now;
          if ((now - startedAt) >= maxLeaseAgeMs) return target;
        }
        const nextExp = Math.min(now + PRESENCE_MAX_TTL_MS, Math.max(target.expiresAt, now + clampedTtl));
        if (nextExp > target.expiresAt) renewed = true;
        return nextExp > target.expiresAt ? { ...target, expiresAt: nextExp } : target;
      });
      if (!renewed) return false;
      const nextExpiresAt = Math.max(...nextTargets.map(t => t.expiresAt));
      agents.set(id, {
        ...current,
        targets: nextTargets,
        expiresAt: nextExpiresAt,
        ttlMs: Math.ceil(Math.min(PRESENCE_MAX_TTL_MS, Math.max(1000, nextExpiresAt - now))),
      });
      return true;
    }
    if (!isActiveTargetAction(current.action)) return false;
    if (onlyBuildingLease && current.buildingLease !== true) return false;
    if (current.buildingLease === true) {
      const startedAt = Number.isFinite(current.leaseStartedAt) ? current.leaseStartedAt : now;
      if ((now - startedAt) >= maxLeaseAgeMs) return false;
    }
    const nextExpiresAt = Math.min(now + PRESENCE_MAX_TTL_MS, Math.max(current.expiresAt, now + clampedTtl));
    if (nextExpiresAt <= current.expiresAt) return false;
    agents.set(id, {
      ...current,
      expiresAt: nextExpiresAt,
      ttlMs: Math.ceil(Math.min(PRESENCE_MAX_TTL_MS, Math.max(1000, nextExpiresAt - now))),
    });
    return true;
  }

  return {
    snapshot,
    get,
    upsert(input, { mergeTargets = false } = {}) {
      const now = Date.now();
      const state = validatePresenceInput(input, now);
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

      const incomingSource = state.source ?? 'explicit-mcp';
      const existingSource = existing?.source ?? 'explicit-mcp';
      // 显式 MCP / orca-direct 优先于零 MCP 观测推导（orca-inferred）
      if (
        existing
        && existing.expiresAt > now
        && incomingSource === 'orca-inferred'
        && existingSource !== 'orca-inferred'
        && isActiveTargetAction(existing.action)
      ) {
        return existing;
      }
      const replacingInferred = Boolean(
        existing
        && existing.expiresAt > now
        && existingSource === 'orca-inferred'
        && incomingSource !== 'orca-inferred',
      );

      const preserveChangeContext = Boolean(
        existing
        && !replacingInferred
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
        const rawBaseTargets = replacingInferred ? [] : existingTargetsOf(existing, now);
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
          : (hasTargetLocator(state) ? [snapshotTargetFromState(state, now + state.ttlMs, now)] : []);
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
      const primaryMerged = (hydratedFromPrimary || (activeMergedTarget && !isActiveTargetAction(state.action)))
        && Array.isArray(nextTargets)
        && nextTargets.length > 0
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
    touchBuildingLeases(agentId, { ttlMs = BUILDING_LEASE_TTL_MS, maxLeaseAgeMs = BUILDING_LEASE_MAX_AGE_MS, now = Date.now() } = {}) {
      return touchTargets(agentId, { ttlMs, maxLeaseAgeMs, onlyBuildingLease: true, now });
    },
    touchAgent(agentId, { ttlMs = 15_000, maxLeaseAgeMs = BUILDING_LEASE_MAX_AGE_MS, now = Date.now() } = {}) {
      return touchTargets(agentId, { ttlMs, maxLeaseAgeMs, onlyBuildingLease: false, now });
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
