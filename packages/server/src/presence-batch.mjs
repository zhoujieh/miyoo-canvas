// @ts-check
import { disposeQuietly } from '@miyoo/schema/errors';
import {
  DONE_LINGER_TTL_MS,
  PRESENCE_MAX_TARGETS,
  PRESENCE_MAX_TTL_MS,
  deriveTargetKey,
  sanitizeDisplayName,
  trimTargets,
  validAgentId,
} from './presence-targets.mjs';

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

/** @param {any} item @param {string} effectiveAction @param {number} ttlMs */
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
function isUnfinishedItem(item) {
  return Boolean(
    item
    && item.status !== 'done'
    && item.status !== 'verified'
    && item.status !== 'replied'
    && !item.legacyResolved,
  );
}

/**
 * 单一真源（SSOT）：聚合同一 `agentId` 名下全部在途活跃批次（`acked` -> `editing`，`notified` -> `thinking`）。
 * 只有全部活跃批次均无剩余未完结条目时，才返回 `done`（短暂停留后清除），防止完成 batch 1 时误清仍在运行的 batch 2 光标。
 * @param {Record<string, any>} [params]
 * @returns {{ mode: 'clear' } | { mode: 'active', payload: any, items: any[] } | { mode: 'done', payload: any, items: any[] }}
 */
export function deriveAggregatedBatchPresence({
  agentId,
  name,
  color,
  agentType,
  doc = null,
  preferredBatchId = null,
  preferredAccepted = false,
  fallbackBatchId = null,
  fallbackItems = [],
  ttlMs = PRESENCE_MAX_TTL_MS,
  doneTtlMs = DONE_LINGER_TTL_MS,
} = {}) {
  if (!validAgentId(agentId)) return { mode: 'clear' };
  const safeName = sanitizeDisplayName(name, 40) ?? agentId.slice(0, 40);
  const safeType = agentType ? sanitizeDisplayName(agentType, 64) : undefined;
  const batches = Array.isArray(doc?.batches) ? doc.batches : [];
  const docItems = Array.isArray(doc?.items) ? doc.items : [];
  const liveById = new Map(docItems.filter(Boolean).map(/** @param {any} item */ item => [item.id, item]));

  /** @type {{ batch: any, action: 'editing' | 'thinking', unfinished: any[] }[]} */
  const ackedEntries = [];
  /** @type {{ batch: any, action: 'editing' | 'thinking', unfinished: any[] }[]} */
  const notifiedEntries = [];

  for (const batch of batches) {
    if (!batch || batch.agentId !== agentId) continue;
    const isAcked = batch.status === 'acked';
    const isNotified = batch.status === 'notified'
      || (preferredAccepted && batch.batchId === preferredBatchId && batch.status === 'unconfirmed');
    if (!isAcked && !isNotified) continue;
    const defaultStatus = isAcked ? 'acked' : 'notified';
    const joined = (batch.frozenItems ?? []).map(/** @param {any} fi */ fi => {
      const live = liveById.get(fi.id);
      return {
        ...fi,
        status: live?.status ?? defaultStatus,
        legacyResolved: Boolean(live?.legacyResolved),
      };
    });
    const unfinished = joined.filter(isUnfinishedItem);
    if (unfinished.length === 0) continue;
    const entry = { batch, action: /** @type {'editing' | 'thinking'} */ (isAcked ? 'editing' : 'thinking'), unfinished };
    if (isAcked) ackedEntries.push(entry);
    else notifiedEntries.push(entry);
  }

  const orderedEntries = [...ackedEntries, ...notifiedEntries];
  if (orderedEntries.length > 0) {
    const primaryTier = ackedEntries.length > 0 ? ackedEntries : notifiedEntries;
    const primaryEntry = (preferredBatchId && primaryTier.find(e => e.batch.batchId === preferredBatchId))
      ?? primaryTier[0];
    const primaryItem = primaryEntry.unfinished[0];
    const primaryBoardId = primaryItem.boardId ?? primaryItem.sceneId;
    const primarySelector = resolveItemSelector(primaryItem);
    const primaryAnchor = normalizeAnchorPoint(primaryItem);
    const primaryRoute = typeof primaryItem.route === 'string' && primaryItem.route ? primaryItem.route.slice(0, 256) : undefined;

    /** @type {Set<string>} */
    const seenItemIds = new Set();
    /** @type {any[]} */
    const aggregatedItems = [];
    /** @type {any[]} */
    const aggregatedTargets = [];
    for (const entry of orderedEntries) {
      for (const item of entry.unfinished) {
        const key = item.id ?? null;
        if (key && seenItemIds.has(key)) continue;
        if (key) seenItemIds.add(key);
        aggregatedItems.push(item);
        aggregatedTargets.push(itemToPresenceTarget(item, entry.action, ttlMs));
      }
    }
    const targets = trimTargets(aggregatedTargets, PRESENCE_MAX_TARGETS);
    return {
      mode: 'active',
      items: aggregatedItems,
      payload: {
        agentId,
        name: safeName,
        ...(color ? { color } : {}),
        ...(safeType ? { agentType: safeType } : {}),
        ...(primaryBoardId ? { boardId: primaryBoardId } : {}),
        ...(primaryItem.sceneId ? { sceneId: primaryItem.sceneId } : {}),
        ...(primaryItem.id ? { itemId: primaryItem.id } : {}),
        ...(primaryEntry.batch.batchId ? { batchId: primaryEntry.batch.batchId } : {}),
        ...(primarySelector ? { selector: primarySelector } : {}),
        ...(primaryAnchor ? { anchor: primaryAnchor, x: primaryAnchor.x, y: primaryAnchor.y } : {}),
        ...(primaryRoute ? { route: primaryRoute } : {}),
        targets,
        action: primaryEntry.action,
        ttlMs,
      },
    };
  }

  const resolvedFallbackItems = Array.isArray(fallbackItems) && fallbackItems.length > 0
    ? fallbackItems
    : (() => {
        if (!fallbackBatchId) return [];
        const b = batches.find(/** @param {any} entry */ entry => entry?.batchId === fallbackBatchId);
        return (b?.frozenItems ?? []).map(/** @param {any} fi */ fi => liveById.get(fi.id) ?? fi).filter(Boolean);
      })();
  const lastItem = [...resolvedFallbackItems].reverse().find(item => item?.boardId ?? item?.sceneId);
  const boardId = lastItem?.boardId ?? lastItem?.sceneId;
  if (!boardId) return { mode: 'clear' };
  const doneBatchId = fallbackBatchId ?? preferredBatchId ?? undefined;
  return {
    mode: 'done',
    items: resolvedFallbackItems,
    payload: {
      agentId,
      name: safeName,
      ...(color ? { color } : {}),
      ...(safeType ? { agentType: safeType } : {}),
      boardId,
      ...(lastItem?.sceneId ? { sceneId: lastItem.sceneId } : {}),
      ...(doneBatchId ? { batchId: doneBatchId } : {}),
      action: 'done',
      ttlMs: doneTtlMs,
    },
  };
}

/**
 * 统一在 `agentAckChanges` / `agentReportChanges` 内同步聚合批次光标并回调 MCP `onPresence`。
 * @param {Record<string, any>} opts
 */
export async function syncAggregatedBatchPresence({
  bound,
  batch,
  doc,
  batchItems,
  presenceHub,
  onPresence,
  logError,
  scope,
}) {
  const authoritativeName = bound.agentLabel || batch.agentLabel || bound.agentId;
  const aggregated = deriveAggregatedBatchPresence({
    agentId: bound.agentId,
    name: authoritativeName,
    agentType: bound.agentType,
    doc,
    preferredBatchId: batch.batchId,
    fallbackBatchId: batch.batchId,
    fallbackItems: batchItems,
  });
  const presenceInfo = {
    agentId: bound.agentId,
    name: authoritativeName,
    agentType: bound.agentType,
    batchId: aggregated.mode === 'active' ? aggregated.payload.batchId : batch.batchId,
    items: aggregated.mode === 'active' ? aggregated.items : batchItems,
    ...(aggregated.mode === 'active' ? { action: aggregated.payload.action, targets: aggregated.payload.targets } : {}),
    derived: aggregated,
  };
  disposeQuietly(() => {
    if (!presenceHub) return;
    if (aggregated.mode === 'clear') presenceHub.removeIfPresent?.(bound.agentId);
    else presenceHub.upsert?.(aggregated.payload);
  }, error => logError?.(scope, error));
  if (onPresence) await onPresence(presenceInfo);
}
