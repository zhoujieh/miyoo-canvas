import { createHash } from 'node:crypto';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { patch, read, SCHEMA_VERSION, StoreError, write } from './schema-backup.mjs';
import { within } from './project-location.mjs';
import { isPlainObject as isObject } from './runtime-utils.mjs';
import { upsertLedgerDeliveryReceipt } from './sqlite-ledger.mjs';

export function hashDeliveryPayload(payload) {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export function hashDeliveryText(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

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

async function ensureSafeProfileDeliveryFile(projectDir, profileDir) {
  if (!profileDir) return null;
  const projectReal = await realpath(projectDir);
  const parentDir = path.dirname(profileDir);
  const parentStat = await lstat(parentDir).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (parentStat?.isSymbolicLink()) {
    throw new Error('本机配置父目录禁止符号链接');
  }
  await mkdir(profileDir, { recursive: true, mode: 0o700 });
  const profileStat = await lstat(profileDir);
  if (profileStat.isSymbolicLink() || !profileStat.isDirectory()) {
    throw new Error('本机配置目录必须是普通目录');
  }
  const profileReal = await realpath(profileDir);
  if (within(projectReal, profileReal)) {
    throw new Error('本机配置目录不得位于项目仓库内');
  }
  const file = path.join(profileReal, 'change-deliveries.json');
  const fileStat = await lstat(file).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (fileStat && (fileStat.isSymbolicLink() || !fileStat.isFile())) {
    throw new Error('宿主投递回执文件必须是普通文件');
  }
  return file;
}

export async function readAllDeliveryReceipts({ projectDir, profileDir } = {}) {
  if (!profileDir) return {};
  const profileStat = await lstat(profileDir).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (!profileStat) return {};
  if (profileStat.isSymbolicLink() || !profileStat.isDirectory()) {
    throw new Error('本机配置目录必须是普通目录');
  }
  const projectReal = await realpath(projectDir);
  const profileReal = await realpath(profileDir);
  if (within(projectReal, profileReal)) {
    throw new Error('本机配置目录不得位于项目仓库内');
  }
  const file = path.join(profileReal, 'change-deliveries.json');
  const fileStat = await lstat(file).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (!fileStat) return {};
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    throw new Error('宿主投递回执文件必须是普通文件');
  }
  const { data } = await read(file);
  return isObject(data?.deliveries) ? data.deliveries : {};
}

export async function readDeliveryReceipt({ projectDir, profileDir, batchId }) {
  const file = await ensureSafeProfileDeliveryFile(projectDir, profileDir);
  if (!file) return null;
  try {
    const { data } = await read(file);
    return isObject(data?.deliveries) ? (data.deliveries[batchId] ?? null) : null;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function saveDeliveryReceipt({ projectDir, profileDir, projectId, receipt }) {
  const file = await ensureSafeProfileDeliveryFile(projectDir, profileDir);
  if (!file) return null;
  const mutate = doc => {
    if (doc.projectId && doc.projectId !== projectId) {
      throw new Error('投递回执文件的 projectId 与当前项目不一致');
    }
    doc.projectId = projectId;
    doc.deliveries ??= {};
    if (['sending', 'notified'].includes(receipt.state) && ['acked', 'done', 'superseded'].includes(doc.deliveries[receipt.batchId]?.state)) return;
    doc.deliveries[receipt.batchId] = receipt;
  };
  for (let attempt = 0; attempt < 8; attempt++) {
    let existing = null;
    try {
      existing = await read(file);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    try {
      const saved = !existing
        ? await write(file, { schema: SCHEMA_VERSION, projectId, deliveries: { [receipt.batchId]: receipt } }, { expectedEtag: null })
        : await patch(file, mutate, { expectedEtag: existing.etag });
      const committed = saved?.data?.deliveries?.[receipt.batchId] ?? receipt;
      try { upsertLedgerDeliveryReceipt({ projectDir, profileDir, projectId, receipt: committed }); } catch { /* SQLite 镜像写入异常不影响主流程 */ }
      return saved;
    } catch (error) {
      if (error instanceof StoreError && error.code === 'ETAG_CONFLICT' && attempt < 7) continue;
      throw error;
    }
  }
  throw new Error('保存宿主投递回执冲突重试耗尽');
}

export async function markDeliveryBatchesRead({
  projectDir,
  profileDir,
  projectId,
  batches = [],
  readAt = new Date().toISOString(),
}) {
  const targetBatches = (batches ?? []).filter(batch => batch && typeof batch.batchId === 'string' && batch.batchId);
  if (!profileDir || !targetBatches.length) return null;
  const file = await ensureSafeProfileDeliveryFile(projectDir, profileDir);
  if (!file) return null;

  const applyReadAt = doc => {
    if (doc.projectId && doc.projectId !== projectId) {
      throw new Error('投递回执文件的 projectId 与当前项目不一致');
    }
    doc.projectId = projectId;
    doc.deliveries ??= {};
    let changed = false;
    for (const batch of targetBatches) {
      const existing = doc.deliveries[batch.batchId];
      if (existing) {
        if (!existing.readAt) {
          doc.deliveries[batch.batchId] = { ...existing, readAt };
          changed = true;
        }
      } else {
        doc.deliveries[batch.batchId] = {
          batchId: batch.batchId,
          agentId: batch.agentId ?? null,
          state: 'notified',
          readAt,
          createdAt: batch.frozenAt ?? readAt,
          updatedAt: readAt,
        };
        changed = true;
      }
    }
    return changed;
  };

  for (let attempt = 0; attempt < 8; attempt++) {
    let existing = null;
    try {
      existing = await read(file);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    try {
      let saved;
      if (!existing) {
        const fresh = { schema: SCHEMA_VERSION, projectId, deliveries: {} };
        applyReadAt(fresh);
        saved = await write(file, fresh, { expectedEtag: null });
      } else {
        const needsWrite = targetBatches.some(batch => !existing.data?.deliveries?.[batch.batchId]?.readAt);
        if (!needsWrite) return existing;
        saved = await patch(file, doc => {
          applyReadAt(doc);
        }, { expectedEtag: existing.etag });
      }
      for (const batch of targetBatches) {
        const rec = saved?.data?.deliveries?.[batch.batchId];
        if (rec) {
          try { upsertLedgerDeliveryReceipt({ projectDir, profileDir, projectId, receipt: rec }); } catch { /* ignore */ }
        }
      }
      return saved;
    } catch (error) {
      if (error instanceof StoreError && error.code === 'ETAG_CONFLICT' && attempt < 7) continue;
      throw error;
    }
  }
  throw new Error('标记批次已读时间戳冲突重试耗尽');
}
