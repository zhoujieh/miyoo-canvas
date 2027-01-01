// @ts-check
import { createHash } from 'node:crypto';
import { SCHEMA_VERSION } from '@miyoo/schema';
import {
  DEFAULT_MAX_DELIVERY_RECEIPTS,
  getLedgerDeliveryReceipt,
  listLedgerDeliveryReceipts,
  markLedgerDeliveryBatchesRead,
  upsertLedgerDeliveryReceipt,
} from '../storage/sqlite-ledger.mjs';

export { DEFAULT_MAX_DELIVERY_RECEIPTS };

export const receiptStoreHooks = {
  /** @param {{ projectDir: string, profileDir?: string | null, projectId: string, receipt: any }} _ctx */
  async beforeSave(_ctx) {},
};

export function hashDeliveryPayload(/** @type {any} */ payload) {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export function hashDeliveryText(/** @type {any} */ text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

/** @param {any} receipt @param {Record<string, any>} [opts] */
export function canReplayHostDelivery(receipt, {
  caller,
  host,
  sessionId,
  environment = null,
  now = false,
  payloadHash,
  textHash,
} = {}) {
  if (!receipt || typeof receipt.requestId !== 'string' || !receipt.requestId.trim()) return false;
  if (receipt.state === 'receipt_expired' || receipt.state === 'superseded') return false;
  if (typeof receipt.messageText !== 'string' || !receipt.textHash) return false;
  if (hashDeliveryText(receipt.messageText) !== receipt.textHash) return false;
  return (
    receipt.caller === caller
    && receipt.host === host
    && receipt.sessionId === sessionId
    && (receipt.environment ?? null) === (environment ?? null)
    && Boolean(receipt.now) === Boolean(now)
    && receipt.payloadHash === payloadHash
    && receipt.textHash === textHash
  );
}

/** @param {{ projectDir?: string, profileDir?: string | null }} [opts] */
export async function readAllDeliveryReceipts({ projectDir = '', profileDir } = {}) {
  if (!profileDir) return {};
  return listLedgerDeliveryReceipts({ projectDir: projectDir || null, profileDir });
}

/** @param {{ projectDir: string, profileDir?: string | null, batchId: string }} opts */
export async function readDeliveryReceipt({ projectDir, profileDir, batchId }) {
  if (!profileDir) return null;
  return getLedgerDeliveryReceipt({ projectDir: projectDir || null, profileDir, batchId });
}

/** @param {{ projectDir: string, profileDir?: string | null, projectId: string, receipt: any, maxReceipts?: number }} opts */
export async function saveDeliveryReceipt({
  projectDir,
  profileDir,
  projectId,
  receipt,
  maxReceipts = DEFAULT_MAX_DELIVERY_RECEIPTS,
}) {
  if (!profileDir) return null;
  await receiptStoreHooks.beforeSave({ projectDir, profileDir, projectId, receipt });
  const committed = upsertLedgerDeliveryReceipt({
    projectDir: projectDir || null,
    profileDir,
    projectId,
    receipt,
    maxReceipts,
  });
  if (!committed) return null;
  return {
    data: {
      schema: SCHEMA_VERSION,
      projectId,
      deliveries: { [committed.batchId]: committed },
    },
    receipt: committed,
  };
}

/** @param {{ projectDir: string, profileDir?: string | null, projectId: string, batches?: any[], readAt?: string, maxReceipts?: number }} opts */
export async function markDeliveryBatchesRead({
  projectDir,
  profileDir,
  projectId,
  batches = [],
  readAt = new Date().toISOString(),
  maxReceipts = DEFAULT_MAX_DELIVERY_RECEIPTS,
}) {
  const targetBatches = (batches ?? []).filter(batch => batch && typeof batch.batchId === 'string' && batch.batchId);
  if (!profileDir || !targetBatches.length) return null;
  const updated = markLedgerDeliveryBatchesRead({
    projectDir: projectDir || null,
    profileDir,
    projectId,
    batches: targetBatches,
    readAt,
    maxReceipts,
  });
  const deliveries = Object.fromEntries(updated.map(item => [item.batchId, item]));
  return {
    data: {
      schema: SCHEMA_VERSION,
      projectId,
      deliveries,
    },
  };
}
