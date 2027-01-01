// @ts-check
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { withFileLock, writeLockedJson } from '@miyoo/schema';
import { BATCH_STATUS } from '../../changes-sync.mjs';

export const CHANGES_ARCHIVE_FILENAME = 'changes.archive.json';
export const DEFAULT_MAX_RETAINED_TERMINAL_BATCHES = 50;

/** @type {Set<string>} */
const TERMINAL_BATCH_STATUSES = new Set([
  BATCH_STATUS.DONE,
  BATCH_STATUS.SUPERSEDED,
  BATCH_STATUS.REPLIED,
  'cancelled',
]);

/**
 * 将 `changes.json` 中超出上限的已结单历史批次拆出，保留最近 `maxRetainedTerminal` 批与全部活动/被引用批次。
 * @template {Record<string, unknown>} T
 * @param {T} doc
 * @param {{ maxRetainedTerminal?: number }} [opts]
 * @returns {{ prunedDoc: T, overflowBatches: Array<Record<string, unknown>> }}
 */
export function partitionArchivedBatches(doc, { maxRetainedTerminal = DEFAULT_MAX_RETAINED_TERMINAL_BATCHES } = {}) {
  const batches = Array.isArray(doc?.batches) ? doc.batches : [];
  const cap = Math.max(1, Number(maxRetainedTerminal) || DEFAULT_MAX_RETAINED_TERMINAL_BATCHES);
  if (batches.length <= cap) return { prunedDoc: doc, overflowBatches: [] };

  /** @type {Set<string>} */
  const referencedBatchIds = new Set();
  /** @type {Set<string>} */
  const pendingVerificationItemIds = new Set();
  const items = Array.isArray(doc?.items) ? doc.items : [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const rec = /** @type {{ id?: unknown, activeBatchId?: unknown, status?: unknown, verified?: unknown }} */ (item);
    if (typeof rec.activeBatchId === 'string' && rec.activeBatchId) referencedBatchIds.add(rec.activeBatchId);
    const id = typeof rec.id === 'string' ? rec.id : '';
    const status = typeof rec.status === 'string' ? rec.status : '';
    const isVerified = status === 'verified' || rec.verified === true;
    const isCancelledTerminal = status === 'cancelled' || status === 'dismissed';
    if (id && !isVerified && !isCancelledTerminal) pendingVerificationItemIds.add(id);
  }

  /** @param {Record<string, unknown>} batch */
  const batchHasPendingItem = batch => {
    if (pendingVerificationItemIds.size === 0) return false;
    if (Array.isArray(batch.frozenItems)) {
      for (const fi of batch.frozenItems) {
        const fid = fi && typeof fi === 'object' ? /** @type {{ id?: unknown }} */ (fi).id : null;
        if (typeof fid === 'string' && pendingVerificationItemIds.has(fid)) return true;
      }
    }
    if (Array.isArray(batch.itemIds)) {
      for (const iid of batch.itemIds) {
        if (typeof iid === 'string' && pendingVerificationItemIds.has(iid)) return true;
      }
    }
    return false;
  };

  /** @type {number[]} */
  const archivableIndices = [];
  for (let i = 0; i < batches.length; i += 1) {
    const batch = /** @type {Record<string, unknown> | null} */ (batches[i]);
    if (!batch || typeof batch !== 'object') continue;
    const status = typeof batch.status === 'string' ? batch.status : '';
    const batchId = typeof batch.batchId === 'string' ? batch.batchId : '';
    if (!TERMINAL_BATCH_STATUSES.has(status)) continue;
    if (batchId && referencedBatchIds.has(batchId)) continue;
    if (batchHasPendingItem(batch)) continue;
    archivableIndices.push(i);
  }

  if (archivableIndices.length <= cap) return { prunedDoc: doc, overflowBatches: [] };
  const overflowCount = archivableIndices.length - cap;
  const overflowIndexSet = new Set(archivableIndices.slice(0, overflowCount));
  /** @type {Array<Record<string, unknown>>} */
  const overflowBatches = [];
  /** @type {unknown[]} */
  const retainedBatches = [];
  for (let i = 0; i < batches.length; i += 1) {
    if (overflowIndexSet.has(i)) overflowBatches.push(/** @type {Record<string, unknown>} */ (batches[i]));
    else retainedBatches.push(batches[i]);
  }
  return {
    prunedDoc: /** @type {T} */ ({ ...doc, batches: retainedBatches }),
    overflowBatches,
  };
}

/**
 * 将溢出的已结单批次按 `batchId` 幂等合并追加写入同目录 `changes.archive.json`（先归档再裁剪，绝不丢数据）。
 * @param {{
 *   descDir: string,
 *   projectId: string,
 *   projectUuid?: string | null,
 *   batches: Array<Record<string, unknown>>,
 *   now?: string,
 * }} opts
 */
export async function appendBatchesToArchive({
  descDir,
  projectId,
  projectUuid = null,
  batches,
  now = new Date().toISOString(),
}) {
  if (!Array.isArray(batches) || batches.length === 0) return { archived: 0 };
  const archiveFile = path.join(descDir, CHANGES_ARCHIVE_FILENAME);
  return withFileLock(archiveFile, async () => {
    /** @type {Array<Record<string, unknown>>} */
    let existingBatches = [];
    try {
      const parsed = JSON.parse(await readFile(archiveFile, 'utf8'));
      if (Array.isArray(parsed?.batches)) existingBatches = parsed.batches;
    } catch (error) {
      const code = /** @type {NodeJS.ErrnoException} */ (error)?.code;
      if (code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }

    /** @type {Map<string, Record<string, unknown>>} */
    const byId = new Map();
    /** @type {Array<Record<string, unknown>>} */
    const anonymous = [];
    for (const entry of [...existingBatches, ...batches]) {
      if (!entry || typeof entry !== 'object') continue;
      const id = typeof entry.batchId === 'string' && entry.batchId ? entry.batchId : '';
      if (id) byId.set(id, entry);
      else anonymous.push(entry);
    }
    const merged = [...byId.values(), ...anonymous];
    const archiveDoc = {
      schemaVersion: 1,
      projectId,
      ...(projectUuid ? { projectUuid } : {}),
      updatedAt: now,
      batches: merged,
    };
    await writeLockedJson(archiveFile, archiveDoc, { holdLock: false });
    return { archived: batches.length, totalArchived: merged.length, archiveFile };
  });
}
