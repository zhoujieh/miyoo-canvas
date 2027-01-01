// @ts-check
import { formatErrorMessage } from '@miyoo/schema/errors';
import {
  handleAcceptanceVerified, isBotOwnedBatch, rollbackBotCheckpoint,
} from '../agents-host/bot-lifecycle.mjs';
import { createChangesDelivery } from './changes-delivery.mjs';
import {
  applyDraftOperation, attachSharedStyleGuidance, buildSharedStyleGuidance,
  projectIdPattern, resolveStyleItemId, sceneIdPattern, styleItemKey,
} from './changes-drafts.mjs';
import { createChangesHttpHandler, createChangesHttpHelpers } from './changes-http.mjs';
import { createChangesMcpHandlers } from './changes-mcp.mjs';
import { attachCropRefToAnnotations } from './changes-prompt.mjs';
import {
  DEFAULT_ACKED_STALE_TIMEOUT_MS, DEFAULT_UNACKED_TIMEOUT_MS,
  reconcileAndUnlockChanges, runForceDismissChangeItems, runMarkChangeItemsHandled,
} from './changes-recovery.mjs';
import {
  activeInFlightDeliveries, assertChangesDocOwnership, assertNoForbiddenCanvasFields, assertProjectMatches, assertSafeProjectDir,
  ChangesError, derivePersistedBoardOwners, emptyChangesDoc, ensureCanvasProjectUuid, getChangesWriteContext, lockBatchInFlightMutation,
  makeFrozenSnapshotItem, markAnnotationRemovedInChanges, migrateChangesOwnershipOnLoad, normalizeChangesDocOwnership, persistCommentResolutions, readBatchKey, readBatchTimestamps,
  readOptionalDoc, readPersistedBoardOwners, readSafeProfile, reconcileInFlightDoc, reconcileInterruptedBatches,
  reject, restoreItemFromNotSentBatch, retryAtomicChanges, runWithChangesWriteContext, saveChangesWithEtag,
  syncAnnotationStatusEdit, unmarkAnnotationRemovedInChanges, withLockedAnnotations,
} from './changes-store.mjs';
import {
  BATCH_STATUS, CHANGE_STATUS, commentItemKey, hydrateItemsForView, resolveUnifiedChangeItemState,
  selectDeliverableItems, summarizeView, syncCommentResolutions, syncDocumentWithAnnotations, UNIFIED_CHANGE_STATE,
} from './changes-sync.mjs';
import { hashDeliveryPayload, readAllDeliveryReceipts, readDeliveryReceipt, resolveHostAdapter, saveDeliveryReceipt } from '../agents-host/host-wakeup.mjs';
import { acquireProjectDocsLock } from '../storage/mutation-coordinator.mjs';
import { defaultOrcaDirectManager } from '../agents-host/orca-direct.mjs';
import { applyBatchPresence, reconcileZombiePresence } from '../collab/presence.mjs';
import { redactHeadersAndSecrets } from '../security-public/public-proxy-policy.mjs';
import { SCHEMA_VERSION } from '../storage/schema-backup.mjs';

function logChangesError(/** @type {string} */ scope, /** @type {unknown} */ error) {
  console.warn(`[miyoo-changes] ${scope}: ${redactHeadersAndSecrets(formatErrorMessage(error))}`);
}

export {
  BATCH_STATUS, buildSharedStyleGuidance, CHANGE_STATUS, ChangesError, commentItemKey, derivePersistedBoardOwners,
  markAnnotationRemovedInChanges, readPersistedBoardOwners, reconcileInterruptedBatches, resolveStyleItemId,
  resolveUnifiedChangeItemState, styleItemKey, syncAnnotationStatusEdit, UNIFIED_CHANGE_STATE, unmarkAnnotationRemovedInChanges,
};

/** @param {Record<string, any>} [opts] */
export async function loadChangeSheet({
  projectDir, profileDir, miyooHomeDir = null, serverInstanceId = null, connectedAgents = [], hostAdapter = null,
  now = new Date().toISOString(), unackedTimeoutMs = DEFAULT_UNACKED_TIMEOUT_MS,
  ackedStaleTimeoutMs = DEFAULT_ACKED_STALE_TIMEOUT_MS, presenceHub = null, directManager = defaultOrcaDirectManager,
  withInternalWrite = null, onMutated = null,
} = {}) {
  return runWithChangesWriteContext({ withInternalWrite, onMutated, projectDir }, async () => {
    const ctx = getChangesWriteContext();
    const { projectReal, projectId, projectUuid: initialProjectUuid, changesFile, annotationsFile, canvasFile } = await assertSafeProjectDir(projectDir);
    let changesRes = await readOptionalDoc(changesFile);
    const beforeEtag = changesRes?.etag ?? null;
    const migrated = await migrateChangesOwnershipOnLoad({
      changesRes, changesFile, canvasFile, projectReal, projectId, projectUuid: initialProjectUuid,
      profileDir, miyooHomeDir,
      readOptionalDoc, retryAtomicChanges, reject, withInternalWrite: ctx?.withInternalWrite ?? null,
    });
    changesRes = migrated.changesRes;
    const projectUuid = migrated.projectUuid;
    const reconciledRes = await reconcileAndUnlockChanges(
      { reject, assertChangesDocOwnership, reconcileInFlightDoc, retryAtomicChanges },
      { changesRes, changesFile, projectId, projectUuid, projectDir: projectReal, profileDir, serverInstanceId, now, unackedTimeoutMs, ackedStaleTimeoutMs, presenceHub, directManager },
    );
    changesRes = reconciledRes.changesRes;
    const autoUnlockedNotice = reconciledRes.autoUnlockedNotice;
    const [annotationsRes, canvasRes, profile, deliveries] = await Promise.all([
      readOptionalDoc(annotationsFile),
      readOptionalDoc(canvasFile),
      readSafeProfile({ projectReal, profileDir, projectId }),
      readAllDeliveryReceipts({ projectDir: projectReal, profileDir }).catch(error => {
        logChangesError('loadChangeSheet-receipts', error);
        return {};
      }),
    ]);
    let rawDoc = changesRes?.data ?? emptyChangesDoc(projectId, projectUuid);
    let annotations = annotationsRes?.data ?? null;
    assertChangesDocOwnership(rawDoc, { projectId, projectUuid });
    rawDoc = normalizeChangesDocOwnership(rawDoc, { projectId, projectUuid });
    if (syncCommentResolutions(rawDoc, annotations, new Date().toISOString()) !== rawDoc) {
      changesRes = await persistCommentResolutions({ projectId, changesFile, annotationsFile, withInternalWrite: ctx?.withInternalWrite ?? null });
      rawDoc = changesRes.data;
      annotations = (await readOptionalDoc(annotationsFile))?.data ?? null;
    }
    const afterEtag = changesRes?.etag ?? null;
    if (afterEtag && afterEtag !== beforeEtag) {
      const notify = onMutated ?? ctx?.onMutated;
      notify?.({ doc: 'changes', etag: afterEtag, stat: changesRes?.stat ?? ctx?.recordedStats?.get(afterEtag) ?? null, patch: { op: 'reconcile' } });
    }
    const reconciled = syncDocumentWithAnnotations(rawDoc, { projectId, canvas: canvasRes?.data ?? null, annotations, now: new Date().toISOString() });
    const adapter = resolveHostAdapter(hostAdapter);
    const items = hydrateItemsForView(reconciled, annotations, { connectedAgents });
    const deliverable = selectDeliverableItems(items);
    const targetItems = deliverable.length ? deliverable : items.slice(0, 1);
    const explicitBinding = adapter.resolveBatchBinding({ profile, projectId, items: targetItems, includeDefault: false });
    const binding = explicitBinding.ok ? explicitBinding : adapter.resolveBatchBinding({ profile, projectId, items: targetItems, includeDefault: true });
    const explicitConflict = !explicitBinding.ok && explicitBinding.reason !== 'unbound' && explicitBinding.reason !== 'empty';
    const boardOwners = derivePersistedBoardOwners({ doc: reconciled, deliveries, hostAdapter });

    return {
      projectId,
      etag: afterEtag,
      data: { schema: SCHEMA_VERSION, projectId, selectedItemId: reconciled.selectedItemId ?? null, items, batches: reconciled.batches },
      summary: summarizeView(items, reconciled.batches),
      ...(autoUnlockedNotice ? { autoUnlockedNotice } : {}),
      boardOwners,
      bindingSummary: explicitBinding.ok
        ? { bound: true, explicit: true, agentId: explicitBinding.agentId, agentLabel: explicitBinding.agentLabel, host: explicitBinding.host }
        : explicitConflict
          ? { bound: false, explicit: false, explicitConflict: true, reason: explicitBinding.reason, message: explicitBinding.message }
          : binding.ok
            ? { bound: true, explicit: false, agentId: binding.agentId, agentLabel: binding.agentLabel, host: binding.host }
            : { bound: false, explicit: false, reason: binding.reason, message: binding.message },
    };
  });
}

/** @param {Record<string, any>} opts */
export async function mutateChangeSheetDrafts({
  projectDir, profileDir, expectedEtag, body, connectedAgents = [], withInternalWrite = null, now = new Date().toISOString(),
}) {
  assertNoForbiddenCanvasFields(body);
  if (Object.hasOwn(body, 'status') || Object.hasOwn(body, 'batches') || Object.hasOwn(body, 'deliveredRevision')) {
    reject(403, 'STATUS_FORBIDDEN', '草稿接口禁止直接修改核验或交付状态');
  }
  const { projectReal, projectId, projectUuid: initialProjectUuid, changesFile, annotationsFile, canvasFile } = await assertSafeProjectDir(projectDir);
  assertProjectMatches(body.projectId, projectId);
  await readSafeProfile({ projectReal, profileDir, projectId });
  const projectUuid = initialProjectUuid ?? await ensureCanvasProjectUuid({ projectReal, canvasFile, profileDir, withInternalWrite });
  const lockDocs = body?.op === 'attachAnchorCrop' ? ['annotations', 'changes'] : ['changes'];
  return acquireProjectDocsLock(projectReal, lockDocs, () => runWithChangesWriteContext({ withInternalWrite, projectDir: projectReal }, async () => {
    const [annotationsRes, canvasRes] = await Promise.all([readOptionalDoc(annotationsFile), readOptionalDoc(canvasFile)]);
    const canvas = canvasRes?.data ?? null;
    let annotations = annotationsRes?.data ?? null;
    const result = await saveChangesWithEtag({
      changesFile, projectId, projectUuid, expectedEtag,
      mutator: (/** @type {any} */ current) => applyDraftOperation(
        syncDocumentWithAnnotations(current, { projectId, canvas, annotations, now }),
        body,
        { projectId, canvas, now, reject },
      ),
    });
    if (body.op === 'attachAnchorCrop' && typeof body.anchorId === 'string' && body.anchorId.trim() && body.cropRef?.id) {
      await withLockedAnnotations(annotationsFile, async (/** @type {any} */ annotationsDoc) => {
        const { changed, doc: updatedAnn } = attachCropRefToAnnotations(annotationsDoc, { anchorId: body.anchorId.trim(), cropRef: body.cropRef });
        if (changed) {
          annotationsDoc.items = updatedAnn.items;
          annotations = updatedAnn;
        }
      }).catch(error => logChangesError('mutateChangeSheetDrafts-attachAnchorCrop', error));
    }
    const hydratedItems = hydrateItemsForView(result.data, annotations, { connectedAgents });
    return { projectId, etag: result.etag, stat: result.stat ?? null, data: { ...result.data, items: hydratedItems }, summary: summarizeView(hydratedItems, result.data.batches) };
  }));
}

const {
  notifyChanges,
  retryBatchDelivery,
  supersedeUnconfirmedBatch,
  resumePendingDirectWaits,
} = createChangesDelivery({
  CHANGE_STATUS,
  BATCH_STATUS,
  sceneIdPattern,
  projectIdPattern,
  ChangesError,
  reject,
  activeInFlightDeliveries,
  readBatchTimestamps,
  readBatchKey,
  assertSafeProjectDir,
  assertProjectMatches,
  assertNoForbiddenCanvasFields,
  readSafeProfile,
  readOptionalDoc, ensureCanvasProjectUuid, saveChangesWithEtag,
  retryAtomicChanges,
  lockBatchInFlightMutation,
  withLockedAnnotations,
  reconcileInFlightDoc,
  syncDocumentWithAnnotations,
  syncCommentResolutions,
  selectDeliverableItems,
  makeFrozenSnapshotItem,
  restoreItemFromNotSentBatch,
  hydrateItemsForView,
  summarizeView,
  buildSharedStyleGuidance,
  derivePersistedBoardOwners,
});

export { notifyChanges, retryBatchDelivery, supersedeUnconfirmedBatch, resumePendingDirectWaits };

/** @param {Record<string, any>} [opts] */
export async function verifyChangeItems({
  projectDir, profileDir, expectedEtag, body = {}, hostAdapter = null, askUserHub = null,
  connectedAgents = [], presenceHub = null, withInternalWrite = null, now = new Date().toISOString(),
} = {}) {
  assertNoForbiddenCanvasFields(body);
  const { projectId: reqProjectId, itemIds, verifiedBy = 'user', allowPending = false } = body;
  if (!Array.isArray(itemIds) || !itemIds.length || itemIds.some(id => typeof id !== 'string' || !id)) {
    reject(422, 'PATCH_INVALID', 'verify 需要非空 itemIds 数组');
  }
  const { projectReal, projectId, changesFile, annotationsFile, canvasFile } = await assertSafeProjectDir(projectDir);
  assertProjectMatches(reqProjectId, projectId);
  await readSafeProfile({ projectReal, profileDir, projectId });

  return acquireProjectDocsLock(projectReal, ['annotations', 'changes'], () => runWithChangesWriteContext({ withInternalWrite, projectDir: projectReal }, async () => {
  const [annotationsRes, canvasRes] = await Promise.all([readOptionalDoc(annotationsFile), readOptionalDoc(canvasFile)]);
  const annotations = annotationsRes?.data ?? null;
  const canvas = canvasRes?.data ?? null;
  const idSet = new Set(itemIds);
  /** @type {string[]} */ const verifiedIds = [];
  /** @type {string[]} */ const newlyVerifiedIds = [];
  /** @type {Set<string>} */ const verifiedAnnotationIds = new Set();

  const result = await saveChangesWithEtag({
    changesFile,
    projectId,
    expectedEtag,
    mutator: (/** @type {any} */ current) => {
      verifiedIds.length = 0;
      newlyVerifiedIds.length = 0;
      verifiedAnnotationIds.clear();
      const synced = syncDocumentWithAnnotations(current, { projectId, canvas, annotations, now });
      const byId = new Map(synced.items.map((/** @type {any} */ item) => [item.id, item]));
      for (const targetId of idSet) {
        const item = byId.get(targetId);
        if (!item) reject(404, 'ITEM_NOT_FOUND', `找不到待验证条目：${targetId}`);
        if (item.kind === 'comment' && item.annotationId) verifiedAnnotationIds.add(item.annotationId);
        if (item.status === CHANGE_STATUS.VERIFIED) continue;
        const inFlight = item.status === CHANGE_STATUS.NOTIFIED || item.status === CHANGE_STATUS.ACKED;
        if (allowPending) {
          if (inFlight || item.removedFromSource) {
            reject(409, 'ITEM_NOT_DONE', `条目 ${targetId} 正在执行中或已移除，无法直接标记已完结`);
          }
        } else if (item.legacyResolved || ![CHANGE_STATUS.DONE, CHANGE_STATUS.REPLIED].includes(item.status) || item.hasUnverifiedFollowUp || (item.revision ?? 1) > (item.deliveredRevision ?? 0)) {
          reject(409, 'ITEM_NOT_DONE', `条目 ${targetId} 尚未完成改完或存在新补评，不能跳过待验证直接核验通过`);
        }
      }
      const nextItems = synced.items.map((/** @type {any} */ item) => {
        if (!idSet.has(item.id)) return item;
        const wasVerified = item.status === CHANGE_STATUS.VERIFIED;
        verifiedIds.push(item.id);
        if (!wasVerified && !allowPending) newlyVerifiedIds.push(item.id);
        if (wasVerified) return item;
        return {
          ...item,
          status: CHANGE_STATUS.VERIFIED,
          legacyResolved: false,
          hasUnverifiedFollowUp: false,
          activeBatchId: null,
          verifiedAt: item.verifiedAt ?? now,
          verifiedBy: String(verifiedBy).slice(0, 64),
          updatedAt: now,
        };
      });
      const nextSelectedId = idSet.has(synced.selectedItemId) ? null : synced.selectedItemId;
      return { ...synced, items: nextItems, selectedItemId: nextSelectedId };
    },
  });

  let nextAnnotations = annotations;
  if (verifiedAnnotationIds.size > 0 && annotationsRes) {
    try {
      await withLockedAnnotations(annotationsFile, async (/** @type {any} */ annotationsDoc) => {
        for (const note of annotationsDoc.items ?? []) {
          if (!note || !verifiedAnnotationIds.has(note.id)) continue;
          note.status = 'resolved';
          note['x-verified'] = true;
        }
        nextAnnotations = annotationsDoc;
      });
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error)?.code !== 'FILE_MISSING') throw error;
    }
  }

  if (presenceHub && verifiedIds.length > 0) {
    reconcileZombiePresence(presenceHub, result.data);
  }

  /** @type {any[]} */ let acceptanceNotifications = [];
  if (newlyVerifiedIds.length > 0) {
    try {
      const deliveries = await readAllDeliveryReceipts({ projectDir: projectReal, profileDir }).catch(error => {
        logChangesError('verifyChangeItems-receipts', error);
        return {};
      });
      const newlyVerifiedSet = new Set(newlyVerifiedIds);
      const verifiedItems = (result.data.items ?? []).filter((/** @type {any} */ item) => newlyVerifiedSet.has(item.id));
      const acceptanceRes = await handleAcceptanceVerified(/** @type {any} */ ({
        projectDir: projectReal, profileDir, projectId, verifiedItems, allItems: result.data.items ?? [],
        canvas, batches: result.data.batches ?? [], deliveries, hostAdapter: resolveHostAdapter(hostAdapter), askUserHub, now,
      }));
      acceptanceNotifications = acceptanceRes?.notifications ?? [];
    } catch (error) {
      logChangesError('verifyChangeItems-acceptanceCallback', error);
    }
  }

  const hydratedItems = hydrateItemsForView(result.data, nextAnnotations, { connectedAgents });
  return {
    projectId, verifiedIds, etag: result.etag, stat: result.stat ?? null,
    ...(acceptanceNotifications.length ? { acceptanceNotifications } : {}),
    data: { ...result.data, items: hydratedItems }, summary: summarizeView(hydratedItems, result.data.batches),
  };
  }));
}

const recoveryDeps = {
  reject, assertNoForbiddenCanvasFields, assertSafeProjectDir, assertProjectMatches, readSafeProfile,
  readOptionalDoc, retryAtomicChanges, saveChangesWithEtag, withLockedAnnotations, syncCommentResolutions,
  syncDocumentWithAnnotations, readDeliveryReceipt, saveDeliveryReceipt, hydrateItemsForView, summarizeView,
};

export async function markChangeItemsHandled(/** @type {Record<string, any>} */ opts = {}) {
  return runWithChangesWriteContext({ withInternalWrite: opts.withInternalWrite ?? null, projectDir: opts.projectDir }, () =>
    runMarkChangeItemsHandled(recoveryDeps, opts));
}

export async function forceDismissChangeItems(/** @type {Record<string, any>} */ opts = {}) {
  return acquireProjectDocsLock(opts.projectDir, ['annotations', 'changes'], () =>
    runWithChangesWriteContext({ withInternalWrite: opts.withInternalWrite ?? null, projectDir: opts.projectDir }, () =>
      runForceDismissChangeItems(recoveryDeps, opts)));
}

/** @param {Record<string, any>} [opts] */
export async function recallChangeItems({
  projectDir,
  profileDir,
  expectedEtag,
  body = {},
  hostAdapter = null,
  serverInstanceId = null,
  connectedAgents = [],
  presenceHub = null,
  now = new Date().toISOString(),
} = {}) {
  assertNoForbiddenCanvasFields(body);
  const { projectId: reqProjectId, itemIds } = body;
  if (!Array.isArray(itemIds) || !itemIds.length || itemIds.some(id => typeof id !== 'string' || !id)) {
    reject(422, 'PATCH_INVALID', 'recall 需要非空 itemIds 数组');
  }
  const { projectReal, projectId, changesFile, annotationsFile, canvasFile } = await assertSafeProjectDir(projectDir);
  assertProjectMatches(reqProjectId, projectId);
  await readSafeProfile({ projectReal, profileDir, projectId });

  const [annotationsRes, canvasRes] = await Promise.all([readOptionalDoc(annotationsFile), readOptionalDoc(canvasFile)]);
  const annotations = annotationsRes?.data ?? null;
  const canvas = canvasRes?.data ?? null;
  const targetSet = new Set(itemIds);
  /** @type {string[]} */ const recalledIds = [];
  /** @type {any[]} */ let touchedBatches = [];

  const result = await saveChangesWithEtag({
    changesFile,
    projectId,
    expectedEtag,
    mutator: (/** @type {any} */ current) => {
      recalledIds.length = 0;
      touchedBatches = [];
      const recovered = reconcileInFlightDoc(current, { serverInstanceId, now }).doc;
      const synced = syncDocumentWithAnnotations(recovered, { projectId, canvas, annotations, now });
      const byId = new Map(synced.items.map((/** @type {any} */ item) => [item.id, item]));
      const batchesById = new Map((synced.batches ?? []).map((/** @type {any} */ batch) => [batch.batchId, batch]));
      const recalledByBatch = new Map();

      for (const id of targetSet) {
        const item = byId.get(id);
        if (!item) reject(404, 'ITEM_NOT_FOUND', `找不到待撤回条目：${id}`);
        if ([CHANGE_STATUS.ACKED, CHANGE_STATUS.DONE, CHANGE_STATUS.VERIFIED].includes(item.status)) {
          reject(409, 'ITEM_ALREADY_ACKED', `条目 ${id} 已进入处理或完成阶段，无法撤回`);
        }
        if (item.status !== CHANGE_STATUS.NOTIFIED || !item.activeBatchId) {
          reject(409, 'ITEM_NOT_QUEUED', `条目 ${id} 当前不在排队状态，无需撤回`);
        }
        const batch = batchesById.get(item.activeBatchId);
        if (!batch) reject(409, 'ITEM_NOT_QUEUED', `条目 ${id} 未关联可撤回的排队批次`);
        if ([BATCH_STATUS.PREPARING, BATCH_STATUS.SENDING].includes(batch.status)) {
          reject(409, 'IN_FLIGHT', '批次仍在投递中，请稍后再试');
        }
        if (batch.status === BATCH_STATUS.UNCONFIRMED) {
          reject(409, 'UNCONFIRMED_BATCH_PENDING', '未确认批次需先核对或废止，不能直接撤回');
        }
        if ([BATCH_STATUS.ACKED, BATCH_STATUS.DONE].includes(batch.status)) {
          reject(409, 'ITEM_ALREADY_ACKED', 'Agent 已接单或完成处理，无法撤回');
        }
        if (batch.status !== BATCH_STATUS.NOTIFIED) {
          reject(409, 'BATCH_NOT_RECALLABLE', `批次 ${batch.batchId} 当前状态 (${batch.status}) 不支持撤回`);
        }
        recalledIds.push(id);
        const list = recalledByBatch.get(batch.batchId) ?? new Set();
        list.add(id);
        recalledByBatch.set(batch.batchId, list);
      }

      const nextItems = synced.items.map((/** @type {any} */ item) => (
        targetSet.has(item.id) ? restoreItemFromNotSentBatch(item, now) : item
      ));

      const nextBatches = (synced.batches ?? []).map((/** @type {any} */ batch) => {
        const removedSet = recalledByBatch.get(batch.batchId);
        if (!removedSet) return batch;
        const remainingFrozen = (batch.frozenItems ?? []).filter((/** @type {any} */ fi) => !removedSet.has(fi.id));
        if (!remainingFrozen.length) {
          const updated = {
            ...batch,
            status: BATCH_STATUS.SUPERSEDED,
            deliveryState: 'superseded',
            sceneIds: [],
            frozenItems: [],
            payloadHash: hashDeliveryPayload({
              projectId,
              agentId: batch.agentId ?? null,
              frozenItems: [],
            }),
            supersededAt: now,
            errorReason: 'recalled_by_user',
            errorMessage: '用户已撤回排队条目，该批次已取消',
            updatedAt: now,
          };
          touchedBatches.push({ batch: updated, emptied: true });
          return updated;
        }
        const nextSceneIds = Array.from(new Set(remainingFrozen.map((/** @type {any} */ fi) => fi.sceneId)));
        const nextPayloadHash = hashDeliveryPayload({
          projectId,
          agentId: batch.agentId ?? null,
          frozenItems: remainingFrozen,
        });
        const updated = {
          ...batch,
          sceneIds: nextSceneIds,
          payloadHash: nextPayloadHash,
          frozenItems: remainingFrozen,
          updatedAt: now,
        };
        touchedBatches.push({ batch: updated, emptied: false });
        return updated;
      });

      return { ...synced, items: nextItems, batches: nextBatches };
    },
  });

  for (const { batch, emptied } of touchedBatches) {
    const existingReceipt = await readDeliveryReceipt({ projectDir: projectReal, profileDir, batchId: batch.batchId }).catch(error => {
      logChangesError('recallChangeItems-readReceipt', error);
      return null;
    });
    if (!existingReceipt) continue;
    if (['acked', 'done', 'superseded'].includes(existingReceipt.state)) continue;
    await saveDeliveryReceipt({
      projectDir: projectReal,
      profileDir,
      projectId,
      receipt: emptied
        ? {
            ...existingReceipt,
            state: 'superseded',
            payloadHash: batch.payloadHash,
            errorReason: 'recalled_by_user',
            updatedAt: now,
          }
        : {
            ...existingReceipt,
            payloadHash: batch.payloadHash,
            updatedAt: now,
          },
    }).catch(error => logChangesError('recallChangeItems-saveReceipt', error));
  }

  const hydratedItems = hydrateItemsForView(result.data, annotations, { connectedAgents });
  /** @type {Record<string, any>} */
  const deliveries = await readAllDeliveryReceipts({ projectDir: projectReal, profileDir }).catch(error => {
    logChangesError('recallChangeItems-readAllReceipts', error);
    return /** @type {Record<string, any>} */ ({});
  });
  /** @type {any[]} */ const rollbackResults = [];
  for (const { batch, emptied } of touchedBatches) {
    if (!emptied || !batch?.batchId) continue;
    const receipt = deliveries?.[batch.batchId] ?? null;
    if (!isBotOwnedBatch({ batch, receipt })) continue;
    const rb = await rollbackBotCheckpoint(/** @type {any} */ ({
      projectDir: projectReal,
      profileDir,
      projectId,
      batchId: batch.batchId,
      hostAdapter: resolveHostAdapter(hostAdapter),
      reason: 'recalled_by_user',
    })).catch(error => {
      logChangesError('recallChangeItems-rollbackBotCheckpoint', error);
      return null;
    });
    if (rb && rb.reason !== 'no_checkpoint') rollbackResults.push(rb);
  }
  try {
    if (presenceHub) {
      const liveAgents = presenceHub.snapshot?.()?.agents ?? [];
      for (const { batch, emptied } of touchedBatches) {
        if (!batch?.agentId) continue;
        const live = liveAgents.find((/** @type {any} */ a) => a.agentId === batch.agentId);
        if (!live || live.batchId !== batch.batchId) continue;
        if (emptied) {
          presenceHub.removeIfPresent?.(batch.agentId);
        } else {
          const liveById = new Map((result.data.items ?? []).map((/** @type {any} */ item) => [item.id, item]));
          const remainingItems = (batch.frozenItems ?? []).map((/** @type {any} */ fi) => {
            const item = liveById.get(fi.id);
            return {
              ...fi,
              status: item?.status ?? CHANGE_STATUS.NOTIFIED,
              legacyResolved: Boolean(item?.legacyResolved),
            };
          });
          const conn = connectedAgents.find((/** @type {any} */ a) => a.agentId === batch.agentId);
          applyBatchPresence(presenceHub, {
            agentId: batch.agentId,
            name: conn?.name || batch.agentLabel || batch.agentId,
            agentType: conn?.agentType ?? undefined,
            color: conn?.color ?? undefined,
            batchId: batch.batchId,
            items: remainingItems,
            action: live.action || 'thinking',
          });
        }
      }
    }
  } catch (error) {
    logChangesError('recallChangeItems-presenceUpdate', error);
  }
  return {
    ok: true,
    statusCode: 200,
    projectId,
    recalledIds,
    etag: result.etag,
    ...(rollbackResults.length ? { rollbackResults } : {}),
    boardOwners: derivePersistedBoardOwners({ doc: result.data, deliveries, hostAdapter }),
    data: { ...result.data, items: hydratedItems },
    summary: summarizeView(hydratedItems, result.data.batches),
  };
}

const { agentGetChanges, agentAckChanges, agentReportChanges } = createChangesMcpHandlers({
  reject, assertSafeProjectDir, assertProjectMatches, readSafeProfile, readOptionalDoc, emptyChangesDoc,
  retryAtomicChanges, attachSharedStyleGuidance, readBatchTimestamps, readBatchKey, acquireProjectDocsLock, runWithChangesWriteContext,
});

export { agentGetChanges, agentAckChanges, agentReportChanges };

const { readChangesJsonBody, parseChangesIfMatch, assertBrowserWriteAuthorized } = createChangesHttpHelpers({ reject });

export { readChangesJsonBody, parseChangesIfMatch, assertBrowserWriteAuthorized };

const baseHandleChangesRequest = createChangesHttpHandler({
  ChangesError, reject, readChangesJsonBody, parseChangesIfMatch, assertBrowserWriteAuthorized,
  loadChangeSheet, mutateChangeSheetDrafts, notifyChanges, retryBatchDelivery,
  supersedeUnconfirmedBatch, recallChangeItems, verifyChangeItems, markChangeItemsHandled, forceDismissChangeItems,
});

/** @param {any} request @param {Record<string, any>} opts */
export async function handleChangesRequest(request, opts = {}) {
  return runWithChangesWriteContext({
    withInternalWrite: opts.withInternalWrite ?? null,
    projectDir: opts.projectDir ?? null,
    onMutated: opts.onMutated ?? null,
  }, async () => {
    const ctx = getChangesWriteContext();
    const rawOnMutated = opts.onMutated;
    const wrappedOnMutated = typeof rawOnMutated === 'function'
      ? (/** @type {any} */ info) => {
          if (info && typeof info === 'object' && typeof info.doc === 'string') {
            const stat = info.stat ?? (info.etag ? ctx?.recordedStats?.get(info.etag) ?? null : null);
            const ann = info.checkAnnotations ? ctx?.recordedStats?.get('__last_annotations__') : null;
            return rawOnMutated({
              ...info,
              stat,
              ...(ann ? { annotationsEtag: ann.etag, annotationsStat: ann.stat } : {}),
            });
          }
          return rawOnMutated(info);
        }
      : null;
    if (ctx) ctx.onMutated = wrappedOnMutated;
    return baseHandleChangesRequest(request, { ...opts, onMutated: wrappedOnMutated });
  });
}
