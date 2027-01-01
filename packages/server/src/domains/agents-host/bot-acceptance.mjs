// @ts-check
import { disposeQuietly } from '@miyoo/schema/errors';
import {
  buildMergeConflictAskPayload,
  scrubRawErrorText,
} from './bot-checkpoint.mjs';
import { isPlainObject as isObject } from '../kernel/runtime-utils.mjs';

function normalizeIsolatedPreviewId(/** @type {unknown} */ raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'default') return null;
  return trimmed.slice(0, 120);
}

function normalizeIsolatedWorktree(/** @type {unknown} */ raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, 240) : null;
}

/** @param {any} canvas @param {unknown} boardId */
function findBoardPreviewId(canvas, boardId) {
  if (!isObject(canvas) || typeof boardId !== 'string' || !boardId.trim()) return null;
  const targetId = boardId.trim();
  /** @param {any} node @returns {string | null} */
  const visit = node => {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) {
      for (const entry of node) {
        const hit = visit(entry);
        if (hit) return hit;
      }
      return null;
    }
    if (node.id === targetId) {
      const preview = normalizeIsolatedPreviewId(node['x-preview']);
      const serviceId = typeof node.source?.service === 'string' ? node.source.service.trim() : null;
      return (!preview || (serviceId && preview === serviceId)) ? null : preview;
    }
    for (const key of ['scenes', 'boards', 'children', 'groups']) {
      if (Array.isArray(node[key])) {
        const hit = visit(node[key]);
        if (hit) return hit;
      }
    }
    return null;
  };
  return visit(canvas);
}

/** @param {any} item */
function isDeletedChangeItem(item) {
  return Boolean(!item || item.removedFromSource === true || item.deleted === true || item.status === 'removed');
}

/** @param {any} item */
function isVerifiedChangeItem(item) {
  return item?.status === 'verified';
}

/** @param {any} item @param {any[]} batches */
function matchBatchForItem(item, batches) {
  return (batches ?? [])
    .filter((/** @type {any} */ b) => b && (b.batchId === item.activeBatchId || (b.frozenItems ?? []).some((/** @type {any} */ fi) => fi.id === item.id)))
    .at(-1) ?? null;
}

/** @param {{ batch: any, receipt: any, hostAdapter: any }} ctx */
function extractBotIdentity({ batch, receipt, hostAdapter }) {
  const host = receipt?.host ?? batch.dispatchOptions?.host ?? hostAdapter?.defaultHost ?? 'orca';
  const agentParts = typeof batch.agentId === 'string' && batch.agentId.startsWith('bot:') ? batch.agentId.split(':') : [];
  const botId = receipt?.botId ?? (agentParts.length >= 3 ? agentParts.slice(2).join(':') : null);
  const targetAddress = receipt?.targetAddress ?? (botId ? `bot:${botId}` : null);
  return {
    host,
    botId,
    targetAddress,
    bot: { id: botId, botId, host, name: batch.agentLabel ?? botId ?? '总管', agentId: batch.agentId ?? null, targetAddress },
  };
}

/** @param {{ item: any, batch: any, checkpoint: any, canvas: any }} ctx */
function resolveIsolatedScope({ item, batch, checkpoint, canvas }) {
  const previewId = normalizeIsolatedPreviewId(item?.previewId)
    ?? normalizeIsolatedPreviewId(checkpoint?.previewId)
    ?? findBoardPreviewId(canvas, item?.boardId ?? item?.sceneId);
  const isolatedWorktree = normalizeIsolatedWorktree(item?.isolatedWorktree)
    ?? normalizeIsolatedWorktree(checkpoint?.isolatedWorktree)
    ?? normalizeIsolatedWorktree(batch?.dispatchOptions?.isolatedWorktree);
  if (!previewId && !isolatedWorktree) return null;
  return { previewId, isolatedWorktree, scopeId: previewId || isolatedWorktree };
}

/** @param {Record<string, any>} ctx */
export function buildAcceptancePlan({ verifiedItems, allItems, canvas, batches, deliveries, state, hostAdapter, isBotOwnedBatch }) {
  const liveAllItems = Array.isArray(allItems) ? allItems.filter(item => !isDeletedChangeItem(item)) : null;
  /** @type {Map<string, any>} */
  const groups = new Map();
  /** @type {Set<string>} */
  const mainWorkspaceBatchIds = new Set();

  for (const item of verifiedItems) {
    if (!item?.id) continue;
    const matchedBatch = matchBatchForItem(item, batches);
    if (!matchedBatch) continue;
    const receipt = isObject(deliveries) ? deliveries[matchedBatch.batchId] : null;
    const checkpoint = state?.checkpoints?.[matchedBatch.batchId] ?? null;
    if (!isBotOwnedBatch({ batch: matchedBatch, receipt, checkpoint })) continue;
    const isolatedScope = resolveIsolatedScope({ item, batch: matchedBatch, checkpoint, canvas });
    if (!isolatedScope) {
      mainWorkspaceBatchIds.add(matchedBatch.batchId);
      continue;
    }
    const { host, botId, targetAddress, bot } = extractBotIdentity({ batch: matchedBatch, receipt, hostAdapter });
    const groupKey = `${host}:${botId ?? targetAddress}:${isolatedScope.scopeId}`;
    let group = groups.get(groupKey);
    if (!group) {
      group = {
        scopeKey: groupKey, bot, boardId: item.boardId ?? item.sceneId ?? null,
        previewId: isolatedScope.previewId, isolatedWorktree: isolatedScope.isolatedWorktree,
        scopeId: isolatedScope.scopeId, itemIds: [], itemIdSet: new Set(), batchIds: new Set(),
      };
      groups.set(groupKey, group);
    }
    if (!group.itemIdSet.has(item.id)) {
      group.itemIdSet.add(item.id);
      group.itemIds.push(item.id);
    }
    group.batchIds.add(matchedBatch.batchId);
  }
  return { liveAllItems, groups, mainWorkspaceBatchIds };
}

/** @param {string} batchId @param {{ batches: any[], liveAllItems: any[] | null }} ctx */
export function isMainBatchFullyVerified(batchId, { batches, liveAllItems }) {
  if (!liveAllItems) return true;
  const batch = (batches ?? []).find((/** @type {any} */ b) => b?.batchId === batchId) ?? null;
  const frozenSet = new Set((batch?.frozenItems ?? []).map((/** @type {any} */ fi) => fi?.id).filter(Boolean));
  const batchLiveItems = liveAllItems.filter((/** @type {any} */ it) => it.activeBatchId === batchId || frozenSet.has(it.id));
  return !batchLiveItems.some((/** @type {any} */ it) => !isVerifiedChangeItem(it));
}

/** @param {any} group @param {Record<string, any>} ctx */
export function checkAndCollectScopeBarrier(group, { liveAllItems, batches, deliveries, state, canvas, hostAdapter, isBotOwnedBatch }) {
  if (!liveAllItems) return true;
  for (const candidate of liveAllItems) {
    if (!candidate?.id) continue;
    const matchedBatch = matchBatchForItem(candidate, batches);
    if (!matchedBatch) continue;
    const receipt = isObject(deliveries) ? deliveries[matchedBatch.batchId] : null;
    const checkpoint = state?.checkpoints?.[matchedBatch.batchId] ?? null;
    if (!isBotOwnedBatch({ batch: matchedBatch, receipt, checkpoint })) continue;
    const candidateScope = resolveIsolatedScope({ item: candidate, batch: matchedBatch, checkpoint, canvas });
    if (!candidateScope) continue;
    const { host, botId, targetAddress } = extractBotIdentity({ batch: matchedBatch, receipt, hostAdapter });
    if (`${host}:${botId ?? targetAddress}:${candidateScope.scopeId}` !== group.scopeKey) continue;
    if (!isVerifiedChangeItem(candidate)) return false;
    if (!group.itemIdSet.has(candidate.id)) {
      group.itemIdSet.add(candidate.id);
      group.itemIds.push(candidate.id);
    }
    group.batchIds.add(matchedBatch.batchId);
  }
  return true;
}

/** @param {Record<string, any>} opts */
export async function settleAcceptanceGroup({
  group, projectDir, profileDir, projectId, state, notifyFn, askUserHub,
  hostAdapter, gitExec, fallbackConflictAction, now, markScopeSettled, cleanupBotCheckpoint,
}) {
  /** @type {any} */
  let result = { ok: true, supported: false, notified: false };
  if (notifyFn) {
    try {
      const res = await notifyFn({
        bot: group.bot, botId: group.bot.botId, targetAddress: group.bot.targetAddress,
        projectId, boardId: group.boardId, previewId: group.previewId,
        ...(group.isolatedWorktree ? { isolatedWorktree: group.isolatedWorktree } : {}),
        itemIds: group.itemIds, fallbackConflictAction,
      });
      result = isObject(res) ? res : { ok: true, supported: false, notified: false };
    } catch (error) {
      result = {
        ok: false, supported: true, notified: false, reason: 'notify_failed',
        message: scrubRawErrorText(/** @type {Error} */ (error)?.message ?? '通知总管合入失败') || '通知总管合入失败',
      };
    }
  }
  const isConflict = Boolean(result.conflict === true || result.requiresUserDecision === true || result.reason === 'merge_conflict');
  /** @type {any} */
  let conflictAsk = null;
  if (isConflict && fallbackConflictAction === 'ask_user') {
    conflictAsk = buildMergeConflictAskPayload({ boardId: group.boardId, previewId: group.previewId, itemIds: group.itemIds, bot: group.bot, conflictSummary: result.message ?? '' });
    if (typeof askUserHub?.ask === 'function') void disposeQuietly(() => askUserHub.ask(conflictAsk));
  } else if (result.ok !== false) {
    const settledRecord = {
      settledAt: now, host: group.bot.host, botId: group.bot.botId, previewId: group.previewId,
      ...(group.isolatedWorktree ? { isolatedWorktree: group.isolatedWorktree } : {}),
      itemIds: [...group.itemIds], batchIds: [...group.batchIds],
    };
    if (state) state.settledScopes[group.scopeKey] = settledRecord;
    await markScopeSettled({ projectDir, profileDir, projectId, scopeKey: group.scopeKey, record: settledRecord });
    for (const batchId of group.batchIds) {
      await cleanupBotCheckpoint({ projectDir, profileDir, projectId, batchId, checkpoint: state?.checkpoints?.[batchId] ?? null, hostAdapter, gitExec });
    }
  }
  return {
    botId: group.bot.botId, host: group.bot.host, boardId: group.boardId, previewId: group.previewId,
    ...(group.isolatedWorktree ? { isolatedWorktree: group.isolatedWorktree } : {}),
    itemIds: group.itemIds, ok: result.ok !== false,
    notified: Boolean(result.notified ?? (result.ok !== false && result.supported !== false)),
    conflict: isConflict, fallbackAction: isConflict ? fallbackConflictAction : null,
    ...(conflictAsk ? { conflictAsk } : {}),
    ...(result.reason ? { reason: result.reason } : {}),
    ...(result.message ? { message: scrubRawErrorText(String(result.message)).slice(0, 160) } : {}),
    timestamp: now,
  };
}
