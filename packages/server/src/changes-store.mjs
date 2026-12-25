import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { applyDraftOperation } from './changes-drafts.mjs';
import { buildFrozenSnapshotItem } from './changes-prompt.mjs';
import {
  BATCH_STATUS,
  CHANGE_STATUS,
  commentItemKey,
  syncCommentResolutions,
} from './changes-sync.mjs';
import {
  FORBIDDEN_HOST_REQUEST_KEYS,
  readAllDeliveryReceipts,
  resolveHostAdapter,
} from './host-wakeup.mjs';
import { projectIdFor, within } from './project-location.mjs';
import { isPlainObject as isObject } from './runtime-utils.mjs';
import { patch, read, SCHEMA_VERSION, StoreError, validateDocument, write } from './schema-backup.mjs';

export const activeInFlightDeliveries = new Set();
export const readBatchTimestamps = new Map();
export const readBatchKey = (projectId, batchId) => `${projectId}:${batchId}`;

const forbiddenCanvasKeys = new Set([
  'command', 'cmd', 'shell', 'exec', 'url', 'webhook', 'webhookUrl',
  'credentials', 'token', 'password', 'secret',
  ...FORBIDDEN_HOST_REQUEST_KEYS,
]);

export class ChangesError extends Error {
  constructor(status, code, message, details = {}) {
    super(message);
    this.name = 'ChangesError';
    this.status = status;
    this.code = code;
    Object.assign(this, details);
  }
}

export function reject(status, code, message, details) {
  throw new ChangesError(status, code, message, details);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

function isStaleInFlightBatch(batch, { serverInstanceId = null, nowMs = Date.now() } = {}) {
  if (!batch || (batch.status !== BATCH_STATUS.PREPARING && batch.status !== BATCH_STATUS.SENDING)) {
    return false;
  }
  if (activeInFlightDeliveries.has(batch.batchId)) return false;
  if (Number.isInteger(batch.ownerPid) && batch.ownerPid > 0) {
    return batch.ownerPid === process.pid || !isPidAlive(batch.ownerPid);
  }
  const leaseMs = Date.parse(batch.leaseExpiresAt ?? '');
  if (Number.isFinite(leaseMs) && nowMs > leaseMs) return true;
  if (!Number.isFinite(leaseMs) && serverInstanceId && batch.ownerInstanceId !== serverInstanceId) return true;
  if (!batch.ownerPid && !batch.ownerInstanceId && !batch.leaseExpiresAt) return true;
  return false;
}

export function restoreItemFromNotSentBatch(item, now) {
  const rev = item.revision ?? 1;
  const delivered = item.deliveredRevision ?? 0;
  const restoreDone = delivered > 0 && delivered >= rev && !item.hasUnverifiedFollowUp;
  return {
    ...item,
    status: restoreDone ? CHANGE_STATUS.DONE : CHANGE_STATUS.PENDING,
    activeBatchId: null,
    pendingDeliveredRevision: null,
    hasUnverifiedFollowUp: Boolean(item.hasUnverifiedFollowUp || (delivered > 0 && rev > delivered)),
    updatedAt: now,
  };
}

export function reconcileInFlightDoc(doc, { serverInstanceId = null, now = new Date().toISOString() } = {}) {
  const batches = Array.isArray(doc?.batches) ? doc.batches : [];
  const nowMs = Date.parse(now) || Date.now();
  const stalePreparingIds = new Set();
  let changed = false;

  const nextBatches = batches.map(batch => {
    if (!isStaleInFlightBatch(batch, { serverInstanceId, nowMs })) return batch;
    changed = true;
    if (batch.status === BATCH_STATUS.PREPARING) {
      stalePreparingIds.add(batch.batchId);
      return {
        ...batch,
        status: BATCH_STATUS.DELIVERY_FAILED,
        deliveryState: 'failed_not_sent',
        hasHostReceipt: false,
        errorReason: 'interrupted_before_send',
        errorMessage: '通知在预检阶段中断（消息尚未发出），已自动恢复原修改单',
        updatedAt: now,
      };
    }
    return {
      ...batch,
      status: BATCH_STATUS.UNCONFIRMED,
      deliveryState: 'notified_unconfirmed',
      errorReason: 'interrupted_during_send',
      errorMessage: '发送过程中服务中断，暂无法确认对方是否收到，请先重新确认或放弃重发',
      updatedAt: now,
    };
  });

  if (!changed) return { changed: false, doc };
  const nextItems = (doc.items ?? []).map(item => (
    stalePreparingIds.has(item.activeBatchId) ? restoreItemFromNotSentBatch(item, now) : item
  ));
  return {
    changed: true,
    doc: { ...doc, items: nextItems, batches: nextBatches },
  };
}

export async function assertSafeProjectDir(projectDir) {
  const projectReal = await realpath(projectDir);
  const descDir = path.join(projectReal, 'canvas');
  const descStat = await lstat(descDir).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (!descStat || descStat.isSymbolicLink() || !descStat.isDirectory()) {
    reject(403, 'PATH_FORBIDDEN', '描述目录必须位于项目内的普通目录');
  }
  const descReal = await realpath(descDir);
  if (!within(projectReal, descReal)) {
    reject(403, 'PATH_FORBIDDEN', '描述目录越出项目根目录');
  }
  const safeFile = async name => {
    const file = path.join(descReal, `${name}.json`);
    const entry = await lstat(file).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
    if (entry && (entry.isSymbolicLink() || !entry.isFile())) {
      reject(403, 'PATH_FORBIDDEN', `描述文件必须是普通文件：${name}.json`);
    }
    return file;
  };
  return {
    projectReal,
    projectId: projectIdFor(projectReal),
    descReal,
    changesFile: await safeFile('changes'),
    annotationsFile: await safeFile('annotations'),
    canvasFile: await safeFile('canvas'),
  };
}

export async function readSafeProfile({ projectReal, profileDir, projectId }) {
  if (!profileDir) return null;
  const profileStat = await lstat(profileDir).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (!profileStat) return null;
  if (profileStat.isSymbolicLink() || !profileStat.isDirectory()) {
    reject(403, 'PROFILE_INVALID', '本机配置目录必须是普通目录');
  }
  const profileReal = await realpath(profileDir);
  if (within(projectReal, profileReal)) {
    reject(403, 'PROFILE_IN_REPO', '本机配置目录不得位于项目仓库内');
  }
  const profilePath = path.join(profileReal, 'profile.json');
  const fileStat = await lstat(profilePath).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (!fileStat) return null;
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    reject(403, 'PROFILE_INVALID', '本机 profile.json 必须是普通文件');
  }
  const { data } = await read(profilePath);
  if (data?.id && data.id !== projectId) {
    reject(403, 'PROJECT_MISMATCH', '本机 profile.json 的项目 ID 与工作区不匹配');
  }
  return data;
}

export async function readOptionalDoc(file) {
  try {
    return await read(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function emptyChangesDoc(projectId) {
  return {
    schema: SCHEMA_VERSION,
    projectId,
    selectedItemId: null,
    items: [],
    batches: [],
  };
}

export function sanitizeAttachmentSummary(att) {
  if (!isObject(att)) return null;
  const out = {};
  if (att.id !== undefined) out.id = att.id;
  if (att.kind !== undefined) out.kind = att.kind;
  if (att.name !== undefined) out.name = att.name;
  if (att.mime !== undefined) out.mime = att.mime;
  return out;
}

export const makeFrozenSnapshotItem = (item, hydratedAnnotationsById) =>
  buildFrozenSnapshotItem(item, hydratedAnnotationsById, { sanitizeAttachmentSummary });

function assertValidChangesSchema(doc) {
  const issues = validateDocument('changes', doc);
  const errors = issues.filter(item => item.level === 'error');
  if (errors.length) {
    reject(422, 'SCHEMA_INVALID', errors[0].message, { diagnostics: errors });
  }
}

export async function saveChangesWithEtag({ changesFile, projectId, expectedEtag, mutator }) {
  if (expectedEtag === null) {
    const existing = await readOptionalDoc(changesFile);
    if (existing) {
      throw new StoreError('ETAG_CONFLICT', '修改单文件已存在', { currentEtag: existing.etag });
    }
    const base = emptyChangesDoc(projectId);
    const next = (await mutator(base)) ?? base;
    assertValidChangesSchema(next);
    return write(changesFile, next, { expectedEtag: null });
  }
  return patch(changesFile, async current => {
    if (current.projectId && current.projectId !== projectId) {
      reject(403, 'PROJECT_MISMATCH', 'changes.json 的 projectId 与当前项目不一致');
    }
    const next = (await mutator(current)) ?? current;
    assertValidChangesSchema(next);
    return next;
  }, { expectedEtag });
}

export async function retryAtomicChanges({ changesFile, projectId, mutator }) {
  for (let attempt = 0; attempt < 12; attempt++) {
    const existing = await readOptionalDoc(changesFile);
    const etag = existing ? existing.etag : null;
    try {
      return await saveChangesWithEtag({ changesFile, projectId, expectedEtag: etag, mutator });
    } catch (error) {
      if (error instanceof StoreError && error.code === 'ETAG_CONFLICT' && attempt < 11) continue;
      throw error;
    }
  }
  throw new StoreError('LOCK_TIMEOUT', '并发更新修改单重试耗尽');
}

export async function withLockedAnnotations(file, action) {
  for (let attempt = 0; ; attempt++) {
    const source = await readOptionalDoc(file);
    if (!source) throw new StoreError('FILE_MISSING', '标注文件不存在');
    let entered = false;
    try {
      await patch(file, async annotations => {
        entered = true;
        await action(annotations, source.etag);
      }, { expectedEtag: source.etag });
      return;
    } catch (error) {
      if (entered || error.code !== 'ETAG_CONFLICT' || attempt >= 11) throw error;
    }
  }
}

export async function persistCommentResolutions({ projectId, changesFile, annotationsFile, event }) {
  return retryAtomicChanges({
    projectId,
    changesFile,
    mutator: async current => {
      const source = await readOptionalDoc(annotationsFile);
      const now = new Date().toISOString();
      const edit = event && event.etag === source?.etag ? event : null;
      const synced = syncCommentResolutions(current, source?.data, now, edit);
      if (edit?.status !== 'open') return synced;
      const target = synced.items?.find(item => item.kind === 'comment' && item.annotationId === edit.id);
      if (!target?.legacyResolved || target.removedFromSource || target.status === CHANGE_STATUS.VERIFIED) return synced;
      const batch = synced.batches?.find(entry => entry.batchId === target.activeBatchId);
      if ([BATCH_STATUS.PREPARING, BATCH_STATUS.SENDING, BATCH_STATUS.UNCONFIRMED].includes(batch?.status)) return synced;
      const items = synced.items.map(item => (item === target ? { ...item, legacyStatus: 'open' } : item));
      return applyDraftOperation({ ...synced, items }, { op: 'reopen', id: target.id }, { projectId, now, reject });
    },
  });
}

export async function lockBatchInFlightMutation({ changesFile, annotationsFile, projectId, batchId, mutator }) {
  let registered = false;
  try {
    return await retryAtomicChanges({
      changesFile,
      projectId,
      mutator: async current => {
        if (registered) {
          activeInFlightDeliveries.delete(batchId);
          registered = false;
        }
        const nextDoc = await mutator(current);
        activeInFlightDeliveries.add(batchId);
        registered = true;
        return nextDoc;
      },
    });
  } catch (error) {
    if (registered) activeInFlightDeliveries.delete(batchId);
    if (annotationsFile && ['EMPTY_DELIVERY', 'BATCH_SUPERSEDED'].includes(error.code)) {
      const previous = await readOptionalDoc(changesFile);
      if (previous?.data.items?.some(item => item.kind === 'comment')) {
        await persistCommentResolutions({ changesFile, annotationsFile, projectId });
      }
    }
    throw error;
  }
}

async function updateAnnotationRemovalFlag({ projectDir, annotationId, transform }) {
  if (typeof annotationId !== 'string' || !annotationId.trim()) return { changed: false };
  const { projectId, changesFile } = await assertSafeProjectDir(projectDir);
  const existing = await readOptionalDoc(changesFile);
  const targetId = commentItemKey(annotationId);
  if (!existing || !(existing.data.items ?? []).some(item => item?.id === targetId)) return { changed: false };
  let updated = false;
  await retryAtomicChanges({
    changesFile,
    projectId,
    mutator: current => {
      let localChanged = false;
      const items = (current.items ?? []).map(item => {
        if (item?.id !== targetId) return item;
        const next = transform(item);
        if (!next) return item;
        localChanged = true;
        return next;
      });
      updated = localChanged;
      return localChanged ? { ...current, items } : current;
    },
  });
  return { changed: updated };
}

export const markAnnotationRemovedInChanges = ({ projectDir, annotationId, noteText, now = new Date().toISOString() } = {}) =>
  updateAnnotationRemovalFlag({
    projectDir,
    annotationId,
    transform: item => ({
      ...item,
      anchorState: 'removed',
      removedFromSource: true,
      legacyStatus: 'removed',
      ...(noteText !== undefined ? { textSnapshot: noteText } : {}),
      updatedAt: now,
    }),
  });

export const unmarkAnnotationRemovedInChanges = ({ projectDir, annotationId, now = new Date().toISOString() } = {}) =>
  updateAnnotationRemovalFlag({
    projectDir,
    annotationId,
    transform: item => (item.removedFromSource && !item.activeBatchId
      ? { ...item, anchorState: 'located', removedFromSource: false, legacyStatus: 'open', updatedAt: now }
      : null),
  });

export async function syncAnnotationStatusEdit(projectDir, event) {
  const paths = await assertSafeProjectDir(projectDir);
  const previous = await readOptionalDoc(paths.changesFile);
  if (!previous?.data.items?.some(item => item.annotationId === event.id)) return false;
  let changed = false;
  await withLockedAnnotations(paths.annotationsFile, async (_, etag) => {
    if (etag !== event.etag) return;
    const saved = await persistCommentResolutions({ ...paths, event });
    changed = saved.etag !== previous.etag;
  });
  return changed;
}

export function assertNoForbiddenCanvasFields(body) {
  if (!isObject(body)) reject(422, 'PATCH_INVALID', '请求体必须是 JSON 对象');
  for (const key of Object.keys(body)) {
    if (forbiddenCanvasKeys.has(key)) {
      reject(403, 'CANVAS_TARGET_FORBIDDEN', `画布请求禁止指定 ${key}，必须使用本机配置绑定逻辑目标`);
    }
  }
}

export function assertProjectMatches(requestedProjectId, actualProjectId) {
  if (requestedProjectId !== undefined && requestedProjectId !== null && requestedProjectId !== actualProjectId) {
    reject(403, 'PROJECT_MISMATCH', `请求项目 (${requestedProjectId}) 与当前服务端工作区 (${actualProjectId}) 不一致`);
  }
}

export async function reconcileInterruptedBatches({
  projectDir,
  serverInstanceId = null,
  now = new Date().toISOString(),
} = {}) {
  const { projectId, changesFile } = await assertSafeProjectDir(projectDir);
  const existing = await readOptionalDoc(changesFile);
  if (!existing) return { changed: false, projectId, etag: null, data: null };
  if (existing.data.projectId && existing.data.projectId !== projectId) {
    reject(403, 'PROJECT_MISMATCH', 'changes.json 所属项目与工作区不一致');
  }
  const preview = reconcileInFlightDoc(existing.data, { serverInstanceId, now });
  if (!preview.changed) {
    return { changed: false, projectId, etag: existing.etag, data: existing.data };
  }
  const saved = await retryAtomicChanges({
    changesFile,
    projectId,
    mutator: current => reconcileInFlightDoc(current, { serverInstanceId, now }).doc,
  });
  return { changed: true, projectId, etag: saved.etag, data: saved.data };
}

const VALID_OWNER_BATCH_STATUSES = new Set([
  BATCH_STATUS.NOTIFIED,
  BATCH_STATUS.ACKED,
  BATCH_STATUS.DONE,
]);

export function derivePersistedBoardOwners({ doc, deliveries = {}, hostAdapter = null } = {}) {
  const adapter = resolveHostAdapter(hostAdapter);
  const batches = Array.isArray(doc?.batches) ? doc.batches : [];
  const bestByTarget = new Map();

  for (let index = 0; index < batches.length; index += 1) {
    const batch = batches[index];
    if (!batch || typeof batch !== 'object' || !VALID_OWNER_BATCH_STATUSES.has(batch.status)) continue;
    const receipt = isObject(deliveries) ? deliveries[batch.batchId] : null;
    const ownerIdentity = adapter.deriveOwnerIdentity({ batch, receipt });
    const agentId = ownerIdentity?.agentId ?? null;
    if (!agentId) continue;

    const updatedAt = batch.reportedAt || batch.ackedAt || batch.updatedAt || batch.frozenAt || null;
    const timestampMs = updatedAt ? (Date.parse(updatedAt) || 0) : 0;
    const targets = new Set();
    if (Array.isArray(batch.sceneIds)) {
      for (const id of batch.sceneIds) {
        if (typeof id === 'string' && id) targets.add(id);
      }
    }
    for (const fi of batch.frozenItems ?? []) {
      if (typeof fi?.boardId === 'string' && fi.boardId) targets.add(fi.boardId);
      if (typeof fi?.sceneId === 'string' && fi.sceneId) targets.add(fi.sceneId);
    }

    for (const targetId of targets) {
      const prev = bestByTarget.get(targetId);
      if (!prev || timestampMs > prev.timestampMs || (timestampMs === prev.timestampMs && index > prev.index)) {
        bestByTarget.set(targetId, {
          agentId,
          extraFields: ownerIdentity?.extraFields ?? null,
          agentLabel: batch.agentLabel || agentId,
          batchId: batch.batchId,
          status: batch.status,
          updatedAt,
          timestampMs,
          index,
        });
      }
    }
  }

  const owners = {};
  for (const [targetId, entry] of bestByTarget.entries()) {
    owners[targetId] = {
      agentId: entry.agentId,
      ...(entry.extraFields ?? {}),
      agentLabel: entry.agentLabel,
      batchId: entry.batchId,
      status: entry.status,
      updatedAt: entry.updatedAt,
    };
  }
  return owners;
}

export async function readPersistedBoardOwners({ projectDir, profileDir, hostAdapter = null } = {}) {
  const { projectReal, projectId, changesFile } = await assertSafeProjectDir(projectDir);
  const [changesRes, deliveries] = await Promise.all([
    readOptionalDoc(changesFile),
    readAllDeliveryReceipts({ projectDir: projectReal, profileDir }).catch(() => ({})),
  ]);
  if (!changesRes?.data) return {};
  if (changesRes.data.projectId && changesRes.data.projectId !== projectId) return {};
  return derivePersistedBoardOwners({ doc: changesRes.data, deliveries, hostAdapter });
}
