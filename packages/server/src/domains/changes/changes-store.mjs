// @ts-check
import { AsyncLocalStorage } from 'node:async_hooks';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isValidProjectUuid } from '@miyoo/schema';
import { formatErrorMessage } from '@miyoo/schema/errors';
import { appendBatchesToArchive, partitionArchivedBatches } from './changes-archive.mjs';
import {
  assertChangesDocOwnership as assertChangesDocOwnershipCore,
  canvasFileForChanges,
  derivePersistedBoardOwners,
  ensureCanvasProjectUuidOnDisk,
  migrateChangesOwnershipOnLoad,
  normalizeChangesDocOwnership,
  readCanvasProjectUuidFromFile,
} from './changes-ownership.mjs';
import { applyDraftOperation } from './changes-drafts.mjs';
import { buildFrozenSnapshotItem } from './changes-prompt.mjs';
import { BATCH_STATUS, CHANGE_STATUS, commentItemKey, syncCommentResolutions } from './changes-sync.mjs';
import { FORBIDDEN_HOST_REQUEST_KEYS, readAllDeliveryReceipts } from '../agents-host/host-wakeup.mjs';
import { acquireProjectDocsLock, mutateProjectDocument, runPureDocumentMutation } from '../storage/mutation-coordinator.mjs';
import { projectIdFor, within } from '../kernel/project-location.mjs';
import { redactHeadersAndSecrets } from '../security-public/public-proxy-policy.mjs';
import { isPlainObject as isObject } from '../kernel/runtime-utils.mjs';
import { patch, read, SCHEMA_VERSION, StoreError, validateDocument, write } from '../storage/schema-backup.mjs';

/** @type {AsyncLocalStorage<{ withInternalWrite?: any, onMutated?: any, projectDir?: string | null, recordedStats: Map<string, any> }>} */
const changesWriteAls = new AsyncLocalStorage();

export function getChangesWriteContext() {
  return changesWriteAls.getStore() ?? null;
}

/** @template T @param {{ withInternalWrite?: any, onMutated?: any, projectDir?: string | null }} ctx @param {() => Promise<T>} fn */
export function runWithChangesWriteContext(ctx, fn) {
  const prev = changesWriteAls.getStore();
  const store = {
    withInternalWrite: ctx?.withInternalWrite ?? prev?.withInternalWrite ?? null,
    onMutated: ctx?.onMutated ?? prev?.onMutated ?? null,
    projectDir: ctx?.projectDir ?? prev?.projectDir ?? null,
    recordedStats: prev?.recordedStats ?? new Map(),
  };
  return changesWriteAls.run(store, fn);
}

function logChangesStoreError(/** @type {string} */ scope, /** @type {unknown} */ error) {
  console.warn(`[miyoo-changes-store] ${scope}: ${redactHeadersAndSecrets(formatErrorMessage(error))}`);
}

export const activeInFlightDeliveries = new Set();
export const readBatchTimestamps = new Map();
export const readBatchKey = (/** @type {string} */ projectId, /** @type {string} */ batchId) => `${projectId}:${batchId}`;

const forbiddenCanvasKeys = new Set([
  'command', 'cmd', 'shell', 'exec', 'url', 'webhook', 'webhookUrl',
  'credentials', 'token', 'password', 'secret',
  ...FORBIDDEN_HOST_REQUEST_KEYS,
]);

export class ChangesError extends Error {
  /** @param {number} status @param {string} code @param {string} message @param {Record<string, any>} [details] */
  constructor(status, code, message, details = {}) {
    super(message);
    this.name = 'ChangesError';
    this.status = status;
    this.code = code;
    Object.assign(this, details);
  }
}

/** @returns {never} */
export function reject(/** @type {number} */ status, /** @type {string} */ code, /** @type {string} */ message, /** @type {Record<string, any> | undefined} */ details = undefined) {
  throw new ChangesError(status, code, message, details);
}

function isPidAlive(/** @type {number} */ pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error)?.code !== 'ESRCH';
  }
}

/** @param {any} batch @param {{ serverInstanceId?: any, nowMs?: number }} [opts] */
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

export function restoreItemFromNotSentBatch(/** @type {any} */ item, /** @type {string} */ now) {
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

/** @param {any} doc @param {{ serverInstanceId?: any, now?: string }} [opts] */
export function reconcileInFlightDoc(doc, { serverInstanceId = null, now = new Date().toISOString() } = {}) {
  const batches = Array.isArray(doc?.batches) ? doc.batches : [];
  const nowMs = Date.parse(now) || Date.now();
  const stalePreparingIds = new Set();
  let changed = false;

  const nextBatches = batches.map((/** @type {any} */ batch) => {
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
  const nextItems = (doc.items ?? []).map((/** @type {any} */ item) => (
    stalePreparingIds.has(item.activeBatchId) ? restoreItemFromNotSentBatch(item, now) : item
  ));
  return {
    changed: true,
    doc: { ...doc, items: nextItems, batches: nextBatches },
  };
}

export async function assertSafeProjectDir(/** @type {string} */ projectDir) {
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
  const safeFile = async (/** @type {string} */ name) => {
    const file = path.join(descReal, `${name}.json`);
    const entry = await lstat(file).catch(err => (err.code === 'ENOENT' ? null : Promise.reject(err)));
    if (entry && (entry.isSymbolicLink() || !entry.isFile())) {
      reject(403, 'PATH_FORBIDDEN', `描述文件必须是普通文件：${name}.json`);
    }
    return file;
  };
  const canvasFile = await safeFile('canvas');
  return {
    projectReal,
    projectId: projectIdFor(projectReal),
    projectUuid: await readCanvasProjectUuid(canvasFile),
    descReal,
    changesFile: await safeFile('changes'),
    annotationsFile: await safeFile('annotations'),
    canvasFile,
  };
}

export { migrateChangesOwnershipOnLoad, normalizeChangesDocOwnership };

/** @param {string} canvasFile */
export const readCanvasProjectUuid = canvasFile => readCanvasProjectUuidFromFile(canvasFile, readOptionalDoc);

/** @param {{ projectReal: string, canvasFile: string, profileDir?: string | null, miyooHomeDir?: string | null, withInternalWrite?: ((docs: string[], fn: () => Promise<unknown>) => Promise<unknown>) | null }} opts */
export const ensureCanvasProjectUuid = ({ projectReal, canvasFile, profileDir = null, miyooHomeDir = null, withInternalWrite = null }) =>
  ensureCanvasProjectUuidOnDisk({
    projectReal,
    canvasFile,
    profileDir,
    miyooHomeDir,
    readOptionalDoc,
    withInternalWrite: withInternalWrite ?? getChangesWriteContext()?.withInternalWrite ?? null,
  });

/** @param {Record<string, unknown> | null | undefined} doc @param {{ projectId?: string | null, projectUuid?: string | null }} [opts] */
export const assertChangesDocOwnership = (doc, { projectId = null, projectUuid = null } = {}) =>
  assertChangesDocOwnershipCore(doc, { projectId, projectUuid, reject });

/** @param {{ projectReal: string, profileDir?: string | null, projectId: string }} opts */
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

/** @param {string} file @returns {Promise<any>} */
export async function readOptionalDoc(file) {
  try {
    return await read(file);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'ENOENT') return null;
    throw error;
  }
}

export function emptyChangesDoc(/** @type {string} */ projectId, /** @type {string | null} */ projectUuid = null) {
  return {
    schema: SCHEMA_VERSION,
    ...(isValidProjectUuid(projectUuid) ? { projectUuid: projectUuid.trim().toLowerCase() } : {}),
    projectId,
    selectedItemId: null,
    items: [],
    batches: [],
  };
}

export function sanitizeAttachmentSummary(/** @type {any} */ att) {
  if (!isObject(att)) return null;
  /** @type {Record<string, any>} */
  const out = {};
  if (att.id !== undefined) out.id = att.id;
  if (att.kind !== undefined) out.kind = att.kind;
  if (att.name !== undefined) out.name = att.name;
  if (att.mime !== undefined) out.mime = att.mime;
  return out;
}

export const makeFrozenSnapshotItem = (/** @type {any} */ item, /** @type {any} */ hydratedAnnotationsById) =>
  buildFrozenSnapshotItem(item, hydratedAnnotationsById, { sanitizeAttachmentSummary });

function assertValidChangesSchema(/** @type {any} */ doc) {
  const issues = validateDocument('changes', doc);
  const errors = issues.filter(item => item.level === 'error');
  if (errors.length) {
    reject(422, 'SCHEMA_INVALID', errors[0].message, { diagnostics: errors });
  }
}

  const resolveUuid = async (/** @type {string} */ changesFile, /** @type {string | null} */ projectUuid) => (
    isValidProjectUuid(projectUuid) ? projectUuid.trim().toLowerCase() : readCanvasProjectUuid(canvasFileForChanges(changesFile))
  );

  /** @template {Record<string, unknown>} T @param {T} doc @param {{ changesFile: string, projectId: string, projectUuid: string | null }} info */
  async function archiveOverflowBatches(doc, { changesFile, projectId, projectUuid }) {
    const { prunedDoc, overflowBatches } = partitionArchivedBatches(doc);
    if (overflowBatches.length > 0) {
      await appendBatchesToArchive({ descDir: path.dirname(changesFile), projectId, projectUuid, batches: overflowBatches });
    }
    return prunedDoc;
  }

/** @param {{ changesFile: string, projectId: string, projectUuid?: string | null, expectedEtag: string | null, mutator: (doc: any) => any, withInternalWrite?: any }} opts */
export async function saveChangesWithEtag({ changesFile, projectId, projectUuid = null, expectedEtag, mutator, withInternalWrite = null }) {
  const ctx = getChangesWriteContext();
  const internalWrite = withInternalWrite ?? ctx?.withInternalWrite ?? null;
  const projectKey = ctx?.projectDir ?? path.dirname(path.dirname(changesFile));
  const resolvedUuid = await resolveUuid(changesFile, projectUuid);
  const exec = async () => {
    if (expectedEtag === null) {
      const existing = await readOptionalDoc(changesFile);
      if (existing) throw new StoreError('ETAG_CONFLICT', '修改单文件已存在', { currentEtag: existing.etag });
      const base = emptyChangesDoc(projectId, resolvedUuid);
      const next = normalizeChangesDocOwnership((await mutator(base)) ?? base, { projectId, projectUuid: resolvedUuid });
      assertValidChangesSchema(next);
      const finalDoc = await archiveOverflowBatches(next, { changesFile, projectId, projectUuid: resolvedUuid });
      return write(changesFile, finalDoc, { expectedEtag: null });
    }
    return patch(changesFile, async current => {
      assertChangesDocOwnership(current, { projectId, projectUuid: resolvedUuid });
      const normalizedCurrent = normalizeChangesDocOwnership(current, { projectId, projectUuid: resolvedUuid });
      const rawNext = (await mutator(normalizedCurrent)) ?? normalizedCurrent;
      const next = normalizeChangesDocOwnership(rawNext, { projectId, projectUuid: resolvedUuid });
      assertValidChangesSchema(next);
      return archiveOverflowBatches(next, { changesFile, projectId, projectUuid: resolvedUuid });
    }, { expectedEtag });
  };
  const saved = await acquireProjectDocsLock(projectKey, ['changes'], () => (
    typeof internalWrite === 'function' ? internalWrite(['changes'], exec) : exec()
  ));
  if (saved?.etag && saved?.stat) ctx?.recordedStats?.set(saved.etag, saved.stat);
  return saved;
}

/** @param {{ changesFile: string, projectId: string, projectUuid?: string | null, withInternalWrite?: any, mutator: (doc: any, ctx?: any) => any, maxAttempts?: number }} opts */
export async function mutateAtomicChanges({ changesFile, projectId, projectUuid = null, withInternalWrite = null, mutator, maxAttempts = 12 }) {
  const ctx = getChangesWriteContext();
  const projectKey = ctx?.projectDir ?? path.dirname(path.dirname(changesFile));
  const internalWrite = withInternalWrite ?? ctx?.withInternalWrite ?? null;
  const resolvedUuid = await resolveUuid(changesFile, projectUuid);
  const outcome = await mutateProjectDocument({
    filePath: changesFile, projectKey, docs: ['changes'], withInternalWrite: internalWrite, maxAttempts,
    createInitialDoc: () => emptyChangesDoc(projectId, resolvedUuid),
    validateDoc: next => { assertChangesDocOwnership(next, { projectId, projectUuid: resolvedUuid }); assertValidChangesSchema(next); },
    mutator: async (current, mCtx) => {
      assertChangesDocOwnership(current, { projectId, projectUuid: resolvedUuid });
      const step = await mutator(normalizeChangesDocOwnership(current, { projectId, projectUuid: resolvedUuid }), mCtx);
      if (!step || typeof step !== 'object' || step.abort || !step.nextDoc) return step;
      const normalized = normalizeChangesDocOwnership(step.nextDoc, { projectId, projectUuid: resolvedUuid });
      return { ...step, nextDoc: await archiveOverflowBatches(normalized, { changesFile, projectId, projectUuid: resolvedUuid }) };
    },
  });
  if (outcome?.etag && outcome?.stat) ctx?.recordedStats?.set(outcome.etag, outcome.stat);
  return outcome;
}

/** @param {{ changesFile: string, projectId: string, projectUuid?: string | null, mutator: (doc: any) => any, withInternalWrite?: any }} opts */
export async function retryAtomicChanges({ changesFile, projectId, projectUuid = null, mutator, withInternalWrite = null }) {
  const ctx = getChangesWriteContext();
  const effectiveInternalWrite = withInternalWrite ?? ctx?.withInternalWrite ?? null;
  const projectKey = ctx?.projectDir ?? path.dirname(path.dirname(changesFile));
  const resolvedUuid = await resolveUuid(changesFile, projectUuid);
  const result = await runPureDocumentMutation({
    projectKey,
    withInternalWrite: effectiveInternalWrite,
    docs: ['changes'],
    maxAttempts: 12,
    runAttempt: async () => {
      const existing = await readOptionalDoc(changesFile);
      const etag = existing ? existing.etag : null;
      const saved = await saveChangesWithEtag({
        changesFile,
        projectId,
        projectUuid: resolvedUuid,
        expectedEtag: etag,
        mutator,
        withInternalWrite: null,
      });
      return { persisted: true, doc: saved.data, etag: saved.etag, stat: saved.stat ?? null, decision: null };
    },
  });
  if (result?.etag && result?.stat) ctx?.recordedStats?.set(result.etag, result.stat);
  return { data: result.doc, etag: result.etag, stat: result.stat ?? null };
}

/** @param {string} file @param {(annotations: any, etag: string | null) => any} action @param {{ withInternalWrite?: any }} [opts] */
export async function withLockedAnnotations(file, action, { withInternalWrite = null } = {}) {
  const ctx = getChangesWriteContext();
  const internalWrite = withInternalWrite ?? ctx?.withInternalWrite ?? null;
  const projectKey = ctx?.projectDir ?? path.dirname(path.dirname(file));
  return acquireProjectDocsLock(projectKey, ['annotations'], async () => {
    const loop = async () => {
      for (let attempt = 0; ; attempt++) {
        const source = await readOptionalDoc(file);
        if (!source) throw new StoreError('FILE_MISSING', '标注文件不存在');
        let entered = false;
        try {
          const saved = await patch(file, async annotations => {
            entered = true;
            await action(annotations, source.etag);
          }, { expectedEtag: source.etag });
          if (saved?.etag) ctx?.recordedStats?.set('__last_annotations__', { etag: saved.etag, stat: saved.stat ?? null });
          return saved;
        } catch (error) {
          if (entered || /** @type {NodeJS.ErrnoException} */ (error)?.code !== 'ETAG_CONFLICT' || attempt >= 11) throw error;
        }
      }
    };
    return typeof internalWrite === 'function' ? internalWrite(['annotations'], loop) : loop();
  });
}

/** @param {{ projectId: string, changesFile: string, annotationsFile: string, event?: any, withInternalWrite?: any }} opts */
export async function persistCommentResolutions({ projectId, changesFile, annotationsFile, event, withInternalWrite = null }) {
  const projectKey = path.dirname(path.dirname(changesFile));
  return acquireProjectDocsLock(projectKey, ['annotations', 'changes'], () => retryAtomicChanges({
    projectId,
    changesFile,
    withInternalWrite,
    mutator: async current => {
      const source = await readOptionalDoc(annotationsFile);
      const now = new Date().toISOString();
      const edit = event && event.etag === source?.etag ? event : null;
      const synced = syncCommentResolutions(current, source?.data, now, edit);
      if (edit?.status !== 'open') return synced;
      const target = synced.items?.find((/** @type {any} */ item) => item.kind === 'comment' && item.annotationId === edit.id);
      if (!target?.legacyResolved || target.removedFromSource || target.status === CHANGE_STATUS.VERIFIED) return synced;
      const batch = synced.batches?.find((/** @type {any} */ entry) => entry.batchId === target.activeBatchId);
      if ([BATCH_STATUS.PREPARING, BATCH_STATUS.SENDING, BATCH_STATUS.UNCONFIRMED].includes(batch?.status)) return synced;
      const items = synced.items.map((/** @type {any} */ item) => (item === target ? { ...item, legacyStatus: 'open' } : item));
      return applyDraftOperation({ ...synced, items }, { op: 'reopen', id: target.id }, { projectId, now, reject });
    },
  }));
}

/** @param {{ changesFile: string, annotationsFile?: string, projectId: string, batchId: string, mutator: (doc: any) => any, pure?: boolean, withInternalWrite?: any }} opts */
export async function lockBatchInFlightMutation({
  changesFile,
  annotationsFile,
  projectId,
  batchId,
  mutator,
  pure = false,
  withInternalWrite = null,
}) {
  let registered = false;
  try {
    if (pure) {
      const outcome = await mutateAtomicChanges({
        changesFile,
        projectId,
        withInternalWrite,
        mutator: async current => {
          if (registered) {
            activeInFlightDeliveries.delete(batchId);
            registered = false;
          }
          const step = await mutator(current);
          if (!step?.abort) {
            activeInFlightDeliveries.add(batchId);
            registered = true;
          }
          return step;
        },
      });
      return { data: outcome.doc, etag: outcome.etag, persisted: outcome.persisted, decision: outcome.decision };
    }
    return await retryAtomicChanges({
      changesFile,
      projectId,
      withInternalWrite,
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
    if (annotationsFile && ['EMPTY_DELIVERY', 'BATCH_SUPERSEDED'].includes(/** @type {NodeJS.ErrnoException} */ (error)?.code ?? '')) {
      const previous = await readOptionalDoc(changesFile);
      if (previous?.data.items?.some((/** @type {any} */ item) => item.kind === 'comment')) {
        await persistCommentResolutions({ changesFile, annotationsFile, projectId });
      }
    }
    throw error;
  }
}

/** @param {{ projectDir: string, annotationId: string, transform: (item: any) => any, withInternalWrite?: any }} opts */
async function updateAnnotationRemovalFlag({ projectDir, annotationId, transform, withInternalWrite = null }) {
  if (typeof annotationId !== 'string' || !annotationId.trim()) return { changed: false, etag: null, stat: null };
  const { projectReal, projectId, changesFile } = await assertSafeProjectDir(projectDir ?? '');
  return acquireProjectDocsLock(projectReal, ['annotations', 'changes'], async () => {
    const existing = await readOptionalDoc(changesFile);
    const targetId = commentItemKey(annotationId);
    if (!existing || !(existing.data.items ?? []).some((/** @type {any} */ item) => item?.id === targetId)) {
      return { changed: false, etag: null, stat: null };
    }
    const outcome = await mutateAtomicChanges({
      changesFile,
      projectId,
      withInternalWrite,
      mutator: current => {
        let localChanged = false;
        const items = (current.items ?? []).map((/** @type {any} */ item) => {
          if (item?.id !== targetId) return item;
          const next = transform(item);
          if (!next) return item;
          localChanged = true;
          return next;
        });
        if (!localChanged) return { abort: true, decision: { changed: false } };
        return { nextDoc: { ...current, items }, decision: { changed: true } };
      },
    });
    const changed = Boolean(outcome.persisted && outcome.decision?.changed);
    return { changed, etag: changed ? outcome.etag : null, stat: changed ? (outcome.stat ?? null) : null };
  });
}

/** @param {{ projectDir?: string, annotationId?: string, noteText?: any, now?: string, withInternalWrite?: any }} [opts] */
export const markAnnotationRemovedInChanges = ({ projectDir = '', annotationId = '', noteText, now = new Date().toISOString(), withInternalWrite = null } = {}) =>
  updateAnnotationRemovalFlag({
    projectDir,
    annotationId,
    withInternalWrite,
    transform: item => ({
      ...item, anchorState: 'removed', removedFromSource: true, legacyStatus: 'removed',
      ...(noteText !== undefined ? { textSnapshot: noteText } : {}), updatedAt: now,
    }),
  });

/** @param {{ projectDir?: string, annotationId?: string, now?: string, withInternalWrite?: any }} [opts] */
export const unmarkAnnotationRemovedInChanges = ({ projectDir = '', annotationId = '', now = new Date().toISOString(), withInternalWrite = null } = {}) =>
  updateAnnotationRemovalFlag({
    projectDir,
    annotationId,
    withInternalWrite,
    transform: item => (item.removedFromSource && !item.activeBatchId
      ? { ...item, anchorState: 'located', removedFromSource: false, legacyStatus: 'open', updatedAt: now }
      : null),
  });

export async function syncAnnotationStatusEdit(/** @type {string} */ projectDir, /** @type {any} */ event) {
  const paths = await assertSafeProjectDir(projectDir);
  return acquireProjectDocsLock(paths.projectReal, ['annotations', 'changes'], async () => {
    const previous = await readOptionalDoc(paths.changesFile);
    if (!previous?.data.items?.some((/** @type {any} */ item) => item.annotationId === event.id)) return false;
    let changed = false;
    await withLockedAnnotations(paths.annotationsFile, async (_, etag) => {
      if (etag !== event.etag) return;
      const saved = await persistCommentResolutions({ ...paths, event, withInternalWrite: event.withInternalWrite ?? null });
      changed = saved.etag !== previous.etag;
      if (changed) event.onChangesSaved?.({ etag: saved.etag, stat: saved.stat ?? null });
    }, { withInternalWrite: event.withInternalWrite ?? null });
    return changed;
  });
}

export function assertNoForbiddenCanvasFields(/** @type {any} */ body) {
  if (!isObject(body)) reject(422, 'PATCH_INVALID', '请求体必须是 JSON 对象');
  for (const key of Object.keys(body)) {
    if (forbiddenCanvasKeys.has(key)) {
      reject(403, 'CANVAS_TARGET_FORBIDDEN', `画布请求禁止指定 ${key}，必须使用本机配置绑定逻辑目标`);
    }
  }
}

export function assertProjectMatches(/** @type {any} */ requestedProjectId, /** @type {string} */ actualProjectId) {
  if (requestedProjectId !== undefined && requestedProjectId !== null && requestedProjectId !== actualProjectId) {
    reject(403, 'PROJECT_MISMATCH', `请求项目 (${requestedProjectId}) 与当前服务端工作区 (${actualProjectId}) 不一致`);
  }
}

/** @param {{ projectDir?: string, serverInstanceId?: any, now?: string }} [opts] */
export async function reconcileInterruptedBatches({ projectDir, serverInstanceId = null, now = new Date().toISOString() } = {}) {
  const { projectId, projectUuid, changesFile } = await assertSafeProjectDir(projectDir ?? '');
  const existing = await readOptionalDoc(changesFile);
  if (!existing) return { changed: false, projectId, etag: null, data: null };
  assertChangesDocOwnership(existing.data, { projectId, projectUuid });
  const preview = reconcileInFlightDoc(existing.data, { serverInstanceId, now });
  if (!preview.changed) return { changed: false, projectId, etag: existing.etag, data: existing.data };
  const saved = await retryAtomicChanges({ changesFile, projectId, projectUuid, mutator: current => reconcileInFlightDoc(current, { serverInstanceId, now }).doc });
  return { changed: true, projectId, etag: saved.etag, data: saved.data };
}

export { derivePersistedBoardOwners };

/** @param {{ projectDir?: string, profileDir?: any, hostAdapter?: any }} [opts] */
export async function readPersistedBoardOwners({ projectDir = '', profileDir, hostAdapter = null } = {}) {
  const { projectReal, projectId, projectUuid, changesFile } = await assertSafeProjectDir(projectDir ?? '');
  const [changesRes, deliveries] = await Promise.all([
    readOptionalDoc(changesFile),
    readAllDeliveryReceipts({ projectDir: projectReal, profileDir }).catch(error => { logChangesStoreError('readPersistedBoardOwners-receipts', error); return {}; }),
  ]);
  if (!changesRes?.data) return {};
  try {
    assertChangesDocOwnership(changesRes.data, { projectId, projectUuid });
  } catch {
    return {};
  }
  return derivePersistedBoardOwners({ doc: changesRes.data, deliveries, hostAdapter });
}
