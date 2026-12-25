import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { patch, read, SCHEMA_VERSION, StoreError, validateDocument, write } from './schema-backup.mjs';
import { projectIdFor, within } from './project-location.mjs';
import { isPlainObject as isObject } from './runtime-utils.mjs';
import { applyBatchPresence, PRESENCE_MAX_TTL_MS, reconcileZombiePresence } from './presence.mjs';
import { createChangesDelivery } from './changes-delivery.mjs';
import { createChangesHttpHandler, createChangesHttpHelpers } from './changes-http.mjs';
import { createChangesMcpHandlers } from './changes-mcp.mjs';
import { applyPromptDraftOperation, attachCropRefToAnnotations, buildFrozenSnapshotItem, extractStyleAnchorFields } from './changes-prompt.mjs';
import {
  BATCH_STATUS,
  buildSceneMap,
  CHANGE_STATUS,
  commentItemKey,
  hydrateItemsForView,
  pickEffectiveLatestBatch,
  resolveUnifiedChangeItemState,
  selectDeliverableItems,
  summarizeView,
  syncCommentResolutions,
  syncDocumentWithAnnotations,
  UNIFIED_CHANGE_STATE,
} from './changes-sync.mjs';
import { defaultOrcaDirectManager } from './orca-direct.mjs';
import {
  DEFAULT_UNACKED_TIMEOUT_MS,
  reconcileAndUnlockChanges,
  runMarkChangeItemsHandled,
} from './changes-recovery.mjs';
import {
  createDefaultHostAdapter,
  FORBIDDEN_HOST_REQUEST_KEYS,
  hashDeliveryPayload,
  readAllDeliveryReceipts,
  readDeliveryReceipt,
  resolveHostAdapter,
  saveDeliveryReceipt,
} from './host-wakeup.mjs';

export { BATCH_STATUS, CHANGE_STATUS, commentItemKey, resolveUnifiedChangeItemState, UNIFIED_CHANGE_STATE };

const MiB = 1024 ** 2;
const activeInFlightDeliveries = new Set();
const readBatchTimestamps = new Map();
const readBatchKey = (projectId, batchId) => `${projectId}:${batchId}`;
const sceneIdPattern = /^[a-z][a-z0-9_-]{1,63}$/;
const projectIdPattern = /^(?!xn-)[a-z0-9]+(?:-[a-z0-9]+)*$/;
const forbiddenCanvasKeys = new Set([
  'command', 'cmd', 'shell', 'exec', 'url', 'webhook', 'webhookUrl',
  'credentials', 'token', 'password', 'secret',
  ...FORBIDDEN_HOST_REQUEST_KEYS,
]);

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
  if (activeInFlightDeliveries.has(batch.batchId)) {
    return false;
  }
  // 不同端口的实例可以共用一个项目。对方仍存活时，实例 ID 不同或租约
  // 超时均不足以证明其已放弃派发。当前进程的活跃投递已在上面排除。
  if (Number.isInteger(batch.ownerPid) && batch.ownerPid > 0) {
    return batch.ownerPid === process.pid || !isPidAlive(batch.ownerPid);
  }
  const leaseMs = Date.parse(batch.leaseExpiresAt ?? '');
  if (Number.isFinite(leaseMs) && nowMs > leaseMs) {
    return true;
  }
  if (!Number.isFinite(leaseMs) && serverInstanceId && batch.ownerInstanceId !== serverInstanceId) {
    return true;
  }
  if (!batch.ownerPid && !batch.ownerInstanceId && !batch.leaseExpiresAt) {
    return true;
  }
  return false;
}

function restoreItemFromNotSentBatch(item, now) {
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

function reconcileInFlightDoc(doc, { serverInstanceId = null, now = new Date().toISOString() } = {}) {
  const batches = Array.isArray(doc?.batches) ? doc.batches : [];
  const nowMs = Date.parse(now) || Date.now();
  const stalePreparingIds = new Set();
  let changed = false;

  const nextBatches = batches.map(batch => {
    if (!isStaleInFlightBatch(batch, { serverInstanceId, nowMs })) {
      return batch;
    }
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

export class ChangesError extends Error {
  constructor(status, code, message, details = {}) {
    super(message);
    this.name = 'ChangesError';
    this.status = status;
    this.code = code;
    Object.assign(this, details);
  }
}

function reject(status, code, message, details) {
  throw new ChangesError(status, code, message, details);
}

export function styleItemKey(sceneId, selector, prop) {
  return `style:${sceneId}::${selector}::${prop}`;
}

const styleRoute = route => route || '/';

// 样式草稿按 画板 + 完整路由 + 选择器 + 属性 区分。旧数据 id 不含路由，沿用并按记录的路由匹配；
// 同一画板另一页面出现相同选择器和属性时，id 追加路由后缀。画布使用同一规则，两端 id 一致。
export function resolveStyleItemId(items, {
  sceneId,
  selector,
  prop,
  route,
  serviceId = null,
  scopeMode = null,
  ruleSelector = null,
  fallbackSignature = null,
}) {
  if (scopeMode === 'rule' || scopeMode === 'fallback' || ruleSelector || fallbackSignature) {
    const sharedIdx = items.findIndex(item => {
      if (item?.kind !== 'style' || item.prop !== prop) return false;
      if ((item.serviceId ?? null) !== (serviceId ?? null)) return false;
      if (ruleSelector) return item.ruleSelector === ruleSelector;
      if (fallbackSignature) return item.fallbackSignature === fallbackSignature;
      return false;
    });
    if (sharedIdx >= 0) return { id: items[sharedIdx].id, index: sharedIdx };
  }
  const base = styleItemKey(sceneId, selector, prop);
  const wanted = styleRoute(route);
  const legacy = items.findIndex(item => item.id === base);
  if (legacy >= 0 && styleRoute(items[legacy].route) === wanted) return { id: base, index: legacy };
  const suffixed = `${base}@${wanted}`;
  const index = items.findIndex(item => item.id === suffixed);
  if (index >= 0) return { id: suffixed, index };
  return { id: legacy < 0 ? base : suffixed, index: -1 };
}

export function buildSharedStyleGuidance(item) {
  if (!item || (item.scopeMode !== 'rule' && item.scopeMode !== 'fallback')) return null;
  const rule = item.ruleSelector || item.fallbackSignature || '同类降级匹配';
  const count = Number.isInteger(item.affectedCount) && item.affectedCount > 0 ? item.affectedCount : 1;
  const scenes = Array.isArray(item.affectedScenes) && item.affectedScenes.length
    ? item.affectedScenes.join('、')
    : (item.sceneId || '当前画板');
  return `改共享源头（组件、样式类或设计变量，勿在元素上硬写）；命中规则：${rule}；受影响个数：${count}；涉及画板：${scenes}。若备注/说明要求只改这一个，以说明为准。`;
}

function withSharedStyleGuidance(item) {
  if (!item || typeof item !== 'object') return item;
  const copy = structuredClone(item);
  const sharedGuidance = buildSharedStyleGuidance(copy);
  if (sharedGuidance) {
    copy.sharedGuidance = sharedGuidance;
  } else {
    delete copy.sharedGuidance;
  }
  return copy;
}

function attachSharedStyleGuidance(items) {
  return (items ?? []).map(withSharedStyleGuidance);
}

async function assertSafeProjectDir(projectDir) {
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

async function readSafeProfile({ projectReal, profileDir, projectId }) {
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

async function readOptionalDoc(file) {
  try {
    return await read(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function emptyChangesDoc(projectId) {
  return {
    schema: SCHEMA_VERSION,
    projectId,
    selectedItemId: null,
    items: [],
    batches: [],
  };
}

function sanitizeAttachmentSummary(att) {
  if (!isObject(att)) return null;
  const out = {};
  if (att.id !== undefined) out.id = att.id;
  if (att.kind !== undefined) out.kind = att.kind;
  if (att.name !== undefined) out.name = att.name;
  if (att.mime !== undefined) out.mime = att.mime;
  return out;
}

function assertValidChangesSchema(doc) {
  const issues = validateDocument('changes', doc);
  const errors = issues.filter(item => item.level === 'error');
  if (errors.length) {
    reject(422, 'SCHEMA_INVALID', errors[0].message, { diagnostics: errors });
  }
}

async function saveChangesWithEtag({ changesFile, projectId, expectedEtag, mutator }) {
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

async function retryAtomicChanges({ changesFile, projectId, mutator }) {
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

async function lockBatchInFlightMutation({ changesFile, annotationsFile, projectId, batchId, mutator }) {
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
    if (registered) {
      activeInFlightDeliveries.delete(batchId);
    }
    // 拒绝整批时主事务已回滚，仍要记住已入单评论的来源变化，避免旧文件回滚后复活。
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
    changesFile, projectId,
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
    projectDir, annotationId,
    transform: item => ({ ...item, anchorState: 'removed', removedFromSource: true, legacyStatus: 'removed', ...(noteText !== undefined ? { textSnapshot: noteText } : {}), updatedAt: now }),
  });
export const unmarkAnnotationRemovedInChanges = ({ projectDir, annotationId, now = new Date().toISOString() } = {}) =>
  updateAnnotationRemovalFlag({
    projectDir, annotationId,
    transform: item => (item.removedFromSource && !item.activeBatchId ? { ...item, anchorState: 'located', removedFromSource: false, legacyStatus: 'open', updatedAt: now } : null),
  });

// 只保存已入单条目的状态边界，不把一次读取变成对所有标注、批次的重写。
// 在修改单锁内重读来源，避免过期的编辑事件覆盖后来的状态。
async function persistCommentResolutions({ projectId, changesFile, annotationsFile, event }) {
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
      // 只有显式的标注更新可解除历史状态，外部文件回滚为 open 仍保留历史。
      const items = synced.items.map(item => item === target ? { ...item, legacyStatus: 'open' } : item);
      return applyDraftOperation({ ...synced, items }, { op: 'reopen', id: target.id }, { projectId, now });
    },
  });
}

export async function syncAnnotationStatusEdit(projectDir, event) {
  const paths = await assertSafeProjectDir(projectDir);
  const previous = await readOptionalDoc(paths.changesFile);
  if (!previous?.data.items?.some(item => item.annotationId === event.id)) return false;
  // 重开后再次明确处理时来源可能仍为 resolved，须把该显式事件也排在发送边界的一侧。
  let changed = false;
  await withLockedAnnotations(paths.annotationsFile, async (_, etag) => {
    if (etag !== event.etag) return;
    const saved = await persistCommentResolutions({ ...paths, event });
    changed = saved.etag !== previous.etag;
  });
  return changed;
}

function assertNoForbiddenCanvasFields(body) {
  if (!isObject(body)) reject(422, 'PATCH_INVALID', '请求体必须是 JSON 对象');
  for (const key of Object.keys(body)) {
    if (forbiddenCanvasKeys.has(key)) {
      reject(403, 'CANVAS_TARGET_FORBIDDEN', `画布请求禁止指定 ${key}，必须使用本机配置绑定逻辑目标`);
    }
  }
}

function assertProjectMatches(requestedProjectId, actualProjectId) {
  if (requestedProjectId !== undefined && requestedProjectId !== null && requestedProjectId !== actualProjectId) {
    reject(403, 'PROJECT_MISMATCH', `请求项目 (${requestedProjectId}) 与当前服务端工作区 (${actualProjectId}) 不一致`);
  }
}

const makeFrozenSnapshotItem = (item, hydratedAnnotationsById) => buildFrozenSnapshotItem(item, hydratedAnnotationsById, { sanitizeAttachmentSummary });

/**
 * 在服务启动或需要恢复时收敛上一次进程/服务实例遗留的中间态批次：
 * - preparing（预检中，未调宿主 send）-> failed_not_sent，并恢复条目为 pending；
 * - sending（已开始调宿主 send）-> notified_unconfirmed，不盲重发，保留核对与废止入口。
 */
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

/**
 * 读取统一修改单视图（合并 annotations.json 实时原文/附件/回复及本机绑定状态摘要）。
 */
const VALID_OWNER_BATCH_STATUSES = new Set([
  BATCH_STATUS.NOTIFIED,
  BATCH_STATUS.ACKED,
  BATCH_STATUS.DONE,
]);

/**
 * 从有效非作废批次与本机宿主回执账本推导每个画板/场景最近一次接单或负责的 Agent，
 * 以便服务重启或会话短暂重连后在多 Agent 场景下自动路由到原负责会话。
 */
export function derivePersistedBoardOwners({ doc, deliveries = {}, hostAdapter = null } = {}) {
  const adapter = resolveHostAdapter(hostAdapter);
  const batches = Array.isArray(doc?.batches) ? doc.batches : [];
  const bestByTarget = new Map();

  for (let index = 0; index < batches.length; index += 1) {
    const batch = batches[index];
    if (!batch || typeof batch !== 'object' || !VALID_OWNER_BATCH_STATUSES.has(batch.status)) {
      continue;
    }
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
      if (
        !prev
        || timestampMs > prev.timestampMs
        || (timestampMs === prev.timestampMs && index > prev.index)
      ) {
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

export async function loadChangeSheet({ projectDir, profileDir, serverInstanceId = null, connectedAgents = [], hostAdapter = null, now = new Date().toISOString(), unackedTimeoutMs = DEFAULT_UNACKED_TIMEOUT_MS, presenceHub = null, directManager = defaultOrcaDirectManager } = {}) {
  const { projectReal, projectId, changesFile, annotationsFile, canvasFile } = await assertSafeProjectDir(projectDir);
  let changesRes = await readOptionalDoc(changesFile);
  const reconciledRes = await reconcileAndUnlockChanges({ reject, reconcileInFlightDoc, retryAtomicChanges }, { changesRes, changesFile, projectId, serverInstanceId, now, unackedTimeoutMs, presenceHub, directManager });
  changesRes = reconciledRes.changesRes;
  const autoUnlockedNotice = reconciledRes.autoUnlockedNotice;
  const [annotationsRes, canvasRes, profile, deliveries] = await Promise.all([
    readOptionalDoc(annotationsFile),
    readOptionalDoc(canvasFile),
    readSafeProfile({ projectReal, profileDir, projectId }),
    readAllDeliveryReceipts({ projectDir: projectReal, profileDir }).catch(() => ({})),
  ]);
  let rawDoc = changesRes?.data ?? emptyChangesDoc(projectId);
  let annotations = annotationsRes?.data ?? null;
  if (rawDoc.projectId !== projectId) {
    reject(403, 'PROJECT_MISMATCH', 'changes.json 所属项目与工作区不一致');
  }
  if (syncCommentResolutions(rawDoc, annotations, new Date().toISOString()) !== rawDoc) {
    changesRes = await persistCommentResolutions({ projectId, changesFile, annotationsFile });
    rawDoc = changesRes.data;
    annotations = (await readOptionalDoc(annotationsFile))?.data ?? null;
  }
  const reconciled = syncDocumentWithAnnotations(rawDoc, {
    projectId,
    canvas: canvasRes?.data ?? null,
    annotations,
    now: new Date().toISOString(),
  });
  const adapter = resolveHostAdapter(hostAdapter);
  const items = hydrateItemsForView(reconciled, annotations, { connectedAgents });
  const deliverable = selectDeliverableItems(items);
  const targetItems = deliverable.length ? deliverable : items.slice(0, 1);
  const explicitBinding = adapter.resolveBatchBinding({ profile, projectId, items: targetItems, includeDefault: false });
  const binding = explicitBinding.ok
    ? explicitBinding
    : adapter.resolveBatchBinding({ profile, projectId, items: targetItems, includeDefault: true });
  const explicitConflict = !explicitBinding.ok && explicitBinding.reason !== 'unbound' && explicitBinding.reason !== 'empty';

  const boardOwners = derivePersistedBoardOwners({ doc: reconciled, deliveries, hostAdapter });

  return {
    projectId,
    etag: changesRes?.etag ?? null,
    data: {
      schema: SCHEMA_VERSION,
      projectId,
      selectedItemId: reconciled.selectedItemId ?? null,
      items,
      batches: reconciled.batches,
    },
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
}

function applyDraftOperation(doc, body, { projectId, canvas, now }) {
  const op = body.op;
  const items = [...(doc.items ?? [])];
  const sceneMap = buildSceneMap(canvas);

  if (op === 'select') {
    if (body.selectedItemId !== null && typeof body.selectedItemId !== 'string') {
      reject(422, 'PATCH_INVALID', 'selectedItemId 必须是字符串或 null');
    }
    return { ...doc, selectedItemId: body.selectedItemId };
  }

  if (op === 'upsertStyle') {
    const {
      sceneId, selector, changes, note, device, route, serviceId, sceneTitle, elementText, tag,
      scopeMode, ruleSelector, fallbackSignature, affectedCount, affectedScenes,
    } = body;
    if (typeof sceneId !== 'string' || !sceneIdPattern.test(sceneId)) {
      reject(422, 'PATCH_INVALID', 'sceneId 无效');
    }
    if (typeof selector !== 'string' || !selector.trim()) {
      reject(422, 'PATCH_INVALID', 'selector 不能为空');
    }
    if (!Array.isArray(changes) || !changes.length) {
      reject(422, 'PATCH_INVALID', 'changes 必须是非空样式属性数组');
    }
    if (scopeMode !== undefined && scopeMode !== null && !['rule', 'fallback', 'single'].includes(scopeMode)) {
      reject(422, 'PATCH_INVALID', 'scopeMode 无效');
    }
    if (ruleSelector !== undefined && ruleSelector !== null && typeof ruleSelector !== 'string') {
      reject(422, 'PATCH_INVALID', 'ruleSelector 无效');
    }
    if (fallbackSignature !== undefined && fallbackSignature !== null && typeof fallbackSignature !== 'string') {
      reject(422, 'PATCH_INVALID', 'fallbackSignature 无效');
    }
    if (affectedCount !== undefined && affectedCount !== null && (!Number.isInteger(affectedCount) || affectedCount < 1)) {
      reject(422, 'PATCH_INVALID', 'affectedCount 无效');
    }
    if (affectedScenes !== undefined && affectedScenes !== null && (!Array.isArray(affectedScenes) || !affectedScenes.every(id => typeof id === 'string' && sceneIdPattern.test(id)))) {
      reject(422, 'PATCH_INVALID', 'affectedScenes 无效');
    }
    const scene = sceneMap.get(sceneId);
    const resolvedServiceId = serviceId ?? scene?.source?.service ?? null;
    if (resolvedServiceId !== null && (typeof resolvedServiceId !== 'string' || !projectIdPattern.test(resolvedServiceId))) {
      reject(422, 'PATCH_INVALID', 'serviceId 格式无效');
    }

    const resolvedRoute = route ?? scene?.source?.path ?? '/';
    const styleAnchorFields = extractStyleAnchorFields(body, { boardId: sceneId, sceneId, serviceId: resolvedServiceId, route: resolvedRoute, selector, elementText: elementText ?? null, tag: tag ?? null });
    const normalizedAffectedScenes = Array.isArray(affectedScenes) ? [...new Set(affectedScenes)] : affectedScenes;
    for (const change of changes) {
      if (!isObject(change) || typeof change.prop !== 'string' || !change.prop.trim()) {
        reject(422, 'PATCH_INVALID', '样式条目缺少 prop');
      }
      const { id, index } = resolveStyleItemId(items, {
        sceneId,
        selector,
        prop: change.prop,
        route: resolvedRoute,
        serviceId: resolvedServiceId,
        scopeMode: scopeMode ?? null,
        ruleSelector: ruleSelector ?? null,
        fallbackSignature: fallbackSignature ?? null,
      });
      const existingIdx = index >= 0 ? index : undefined;
      const existing = existingIdx !== undefined ? items[existingIdx] : null;
      const before = existing ? existing.before : (change.before ?? null);
      const after = change.after ?? null;
      const token = change.token ?? null;
      const reverted = after === before && !token;

      if (existing) {
        const unpublished = existing.status === CHANGE_STATUS.PENDING && (existing.deliveredRevision ?? 0) === 0;
        if (reverted && unpublished) {
          items.splice(existingIdx, 1);
          continue;
        }
        const nextNote = note !== undefined ? String(note) : (existing.note ?? '');
        const changed = existing.after !== after || existing.token !== token || (existing.note ?? '') !== nextNote;
        const nextRevision = changed ? (existing.revision ?? 1) + 1 : (existing.revision ?? 1);
        const hadDelivery = (existing.deliveredRevision ?? 0) > 0 || Boolean(existing.activeBatchId);
        const nextFollowUp = changed && hadDelivery ? true : Boolean(existing.hasUnverifiedFollowUp);
        const nextStatus = changed && [CHANGE_STATUS.VERIFIED, CHANGE_STATUS.DONE, CHANGE_STATUS.REPLIED].includes(existing.status)
          ? CHANGE_STATUS.PENDING
          : existing.status;

        items[existingIdx] = {
          ...existing,
          ...styleAnchorFields,
          sceneTitle: sceneTitle ?? scene?.title ?? existing.sceneTitle ?? sceneId,
          route: route ?? scene?.source?.path ?? existing.route ?? '/',
          device: device ?? existing.device ?? null,
          serviceId: resolvedServiceId ?? existing.serviceId ?? null,
          elementText: elementText ?? existing.elementText ?? null,
          tag: tag ?? existing.tag ?? null,
          label: change.label ?? existing.label ?? change.prop,
          after,
          token,
          note: nextNote,
          ...(scopeMode !== undefined ? { scopeMode } : {}),
          ...(ruleSelector !== undefined ? { ruleSelector } : {}),
          ...(fallbackSignature !== undefined ? { fallbackSignature } : {}),
          ...(affectedCount !== undefined ? { affectedCount } : {}),
          ...(normalizedAffectedScenes !== undefined ? { affectedScenes: normalizedAffectedScenes } : {}),
          status: nextStatus,
          revision: nextRevision,
          hasUnverifiedFollowUp: nextFollowUp,
          updatedAt: changed ? now : existing.updatedAt,
          verifiedAt: nextStatus === CHANGE_STATUS.VERIFIED ? existing.verifiedAt : null,
          verifiedBy: nextStatus === CHANGE_STATUS.VERIFIED ? existing.verifiedBy : null,
        };
      } else if (!reverted) {
        items.push({
          id,
          ...styleAnchorFields,
          kind: 'style',
          projectId,
          sceneId,
          sceneTitle: sceneTitle ?? scene?.title ?? sceneId,
          route: route ?? scene?.source?.path ?? '/',
          device: device ?? null,
          serviceId: resolvedServiceId,
          selector,
          elementText: elementText ?? null,
          elementKey: selector,
          tag: tag ?? null,
          prop: change.prop,
          label: change.label ?? change.prop,
          before,
          after,
          token,
          note: note !== undefined ? String(note) : '',
          ...(scopeMode !== undefined && { scopeMode }),
          ...(ruleSelector !== undefined && { ruleSelector }),
          ...(fallbackSignature !== undefined && { fallbackSignature }),
          ...(affectedCount !== undefined && { affectedCount }),
          ...(normalizedAffectedScenes !== undefined && { affectedScenes: normalizedAffectedScenes }),
          status: CHANGE_STATUS.PENDING,
          revision: 1,
          deliveredRevision: 0,
          pendingDeliveredRevision: null,
          deliveredReplyCount: 0,
          hasUnverifiedFollowUp: false,
          activeBatchId: null,
          handledBy: null,
          agentSummary: '',
          createdAt: now,
          updatedAt: now,
          verifiedAt: null,
          verifiedBy: null,
        });
      }
    }
    return { ...doc, items };
  }

  if (op === 'deleteStyleDraft') {
    if (typeof body.id !== 'string' || !body.id) reject(422, 'PATCH_INVALID', '缺少条目 id');
    const idx = items.findIndex(item => item.id === body.id);
    if (idx < 0) reject(404, 'ITEM_NOT_FOUND', '待删除条目不存在');
    const item = items[idx];
    const allowDelivered = Boolean(body.allowDelivered);
    const inFlight = item.status === CHANGE_STATUS.NOTIFIED || item.status === CHANGE_STATUS.ACKED;
    if (item.kind !== 'style' || inFlight || (!allowDelivered && (item.status !== CHANGE_STATUS.PENDING || (item.deliveredRevision ?? 0) > 0 || item.activeBatchId))) {
      reject(409, 'DRAFT_LOCKED', allowDelivered ? '执行中的条目不能直接删除' : '仅未发出的样式草稿可直接撤销删除');
    }
    items.splice(idx, 1);
    const nextSelectedId = doc.selectedItemId === body.id ? null : doc.selectedItemId;
    return { ...doc, items, selectedItemId: nextSelectedId };
  }

  if (op === 'reopen') {
    if (typeof body.id !== 'string' || !body.id) reject(422, 'PATCH_INVALID', '缺少条目 id');
    const idx = items.findIndex(item => item.id === body.id);
    if (idx < 0) reject(404, 'ITEM_NOT_FOUND', '要重新纳入的条目不存在');
    const target = items[idx];
    if (target.removedFromSource) {
      reject(409, 'ITEM_REMOVED', '已明确删除的原始标注不能重新纳入待办');
    }
    if (target['x-miyoo-reopened'] && !target.legacyResolved && !body.note) return doc;
    const oldBatchId = target.activeBatchId ?? null;
    if (oldBatchId) {
      const oldBatch = (doc.batches ?? []).find(b => b.batchId === oldBatchId);
      if (oldBatch && (oldBatch.status === BATCH_STATUS.PREPARING || oldBatch.status === BATCH_STATUS.SENDING)) {
        reject(409, 'IN_FLIGHT', '条目所属批次正在投递中，请等待结算后再重新打开');
      }
      if (oldBatch && oldBatch.status === BATCH_STATUS.UNCONFIRMED) {
        reject(409, 'UNCONFIRMED_BATCH_PENDING', '该修改所属批次尚未确认是否送达，请先重新确认或放弃重发后再重新打开');
      }
    }
    const hadDelivery = (target.deliveredRevision ?? 0) > 0 || Boolean(oldBatchId);
    items[idx] = {
      ...target,
      legacyResolved: false,
      ...(target.kind === 'comment' && target.legacyStatus === 'resolved' && { 'x-miyoo-reopened': true }),
      status: CHANGE_STATUS.PENDING,
      revision: (target.revision ?? 1) + 1,
      activeBatchId: null,
      pendingDeliveredRevision: null,
      hasUnverifiedFollowUp: hadDelivery,
      updatedAt: now,
      verifiedAt: null,
      verifiedBy: null,
    };
    let nextBatches = doc.batches ?? [];
    if (oldBatchId) {
      const stillReferenced = items.some(item => item.activeBatchId === oldBatchId);
      if (!stillReferenced) {
        nextBatches = nextBatches.map(b => (
          b.batchId === oldBatchId && [BATCH_STATUS.NOTIFIED, BATCH_STATUS.ACKED].includes(b.status)
            ? {
                ...b,
                status: BATCH_STATUS.SUPERSEDED,
                deliveryState: 'superseded',
                supersededAt: now,
                errorReason: 'reopened_by_user',
                errorMessage: '条目已被重新打开，旧活动批次已失效',
                updatedAt: now,
              }
            : b
        ));
      }
    }
    return { ...doc, items, batches: nextBatches };
  }

  const promptUpdated = applyPromptDraftOperation(doc, body, { projectId, canvas, now, reject, CHANGE_STATUS, sceneIdPattern });
  if (promptUpdated) return promptUpdated;

  reject(422, 'PATCH_INVALID', '不支持的修改单草稿操作');
}

/**
 * 画布端修改单草稿更新（需要匹配的 Origin 与 If-Match ETag）。
 * 绝不允许通过草稿接口伪造 verified/acked/done 或篡改交付批次。
 */
export async function mutateChangeSheetDrafts({ projectDir, profileDir, expectedEtag, body, connectedAgents = [], now = new Date().toISOString() }) {
  assertNoForbiddenCanvasFields(body);
  if (Object.hasOwn(body, 'status') || Object.hasOwn(body, 'batches') || Object.hasOwn(body, 'deliveredRevision')) {
    reject(403, 'STATUS_FORBIDDEN', '草稿接口禁止直接修改核验或交付状态');
  }
  const { projectReal, projectId, changesFile, annotationsFile, canvasFile } = await assertSafeProjectDir(projectDir);
  assertProjectMatches(body.projectId, projectId);
  await readSafeProfile({ projectReal, profileDir, projectId });

  const [annotationsRes, canvasRes] = await Promise.all([
    readOptionalDoc(annotationsFile),
    readOptionalDoc(canvasFile),
  ]);
  const canvas = canvasRes?.data ?? null;
  let annotations = annotationsRes?.data ?? null;

  const result = await saveChangesWithEtag({
    changesFile,
    projectId,
    expectedEtag,
    mutator: current => {
      const synced = syncDocumentWithAnnotations(current, { projectId, canvas, annotations, now });
      return applyDraftOperation(synced, body, { projectId, canvas, now });
    },
  });

  if (body.op === 'attachAnchorCrop' && typeof body.anchorId === 'string' && body.anchorId.trim() && body.cropRef?.id) {
    await withLockedAnnotations(annotationsFile, async annotationsDoc => {
      const { changed, doc: updatedAnn } = attachCropRefToAnnotations(annotationsDoc, {
        anchorId: body.anchorId.trim(),
        cropRef: body.cropRef,
      });
      if (changed) {
        annotationsDoc.items = updatedAnn.items;
        annotations = updatedAnn;
      }
    }).catch(() => {});
  }

  const hydratedItems = hydrateItemsForView(result.data, annotations, { connectedAgents });
  return {
    projectId,
    etag: result.etag,
    data: { ...result.data, items: hydratedItems },
    summary: summarizeView(hydratedItems, result.data.batches),
  };
}

// 与标注 PATCH 共用项目内 annotations.json 的跨进程写锁。只读草稿，
// 锁内开始调用宿主，回执在释放锁后等待。仅在回调尚未执行时重试 ETag 冲突。
async function withLockedAnnotations(file, action) {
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
  readOptionalDoc,
  saveChangesWithEtag,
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

/**
 * 人工验证专属接口（仅限画布同源浏览器调用，MCP Agent 工具不可触发）。
 */
export async function verifyChangeItems({
  projectDir,
  profileDir,
  expectedEtag,
  body = {},
  connectedAgents = [],
  presenceHub = null,
  now = new Date().toISOString(),
} = {}) {
  assertNoForbiddenCanvasFields(body);
  const { projectId: reqProjectId, itemIds, verifiedBy = 'user', allowPending = false } = body;
  if (!Array.isArray(itemIds) || !itemIds.length || itemIds.some(id => typeof id !== 'string' || !id)) {
    reject(422, 'PATCH_INVALID', 'verify 需要非空 itemIds 数组');
  }
  const { projectReal, projectId, changesFile, annotationsFile, canvasFile } = await assertSafeProjectDir(projectDir);
  assertProjectMatches(reqProjectId, projectId);
  await readSafeProfile({ projectReal, profileDir, projectId });

  const [annotationsRes, canvasRes] = await Promise.all([
    readOptionalDoc(annotationsFile),
    readOptionalDoc(canvasFile),
  ]);
  const annotations = annotationsRes?.data ?? null;
  const canvas = canvasRes?.data ?? null;
  const idSet = new Set(itemIds);
  const verifiedIds = [];
  const verifiedAnnotationIds = new Set();

  const result = await saveChangesWithEtag({
    changesFile,
    projectId,
    expectedEtag,
    mutator: current => {
      verifiedIds.length = 0;
      verifiedAnnotationIds.clear();
      const synced = syncDocumentWithAnnotations(current, { projectId, canvas, annotations, now });
      const byId = new Map(synced.items.map(item => [item.id, item]));
      for (const targetId of idSet) {
        const item = byId.get(targetId);
        if (!item) reject(404, 'ITEM_NOT_FOUND', `找不到待验证条目：${targetId}`);
        if (item.kind === 'comment' && item.annotationId) {
          verifiedAnnotationIds.add(item.annotationId);
        }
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
      const nextItems = synced.items.map(item => {
        if (!idSet.has(item.id)) return item;
        verifiedIds.push(item.id);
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

  // 评论条目验证通过后同步将 annotations.json 中对应标注标为已解决/已验证，使画板气泡与弹窗同步隐藏，同时在修改单「历史」保留完整记录。
  let nextAnnotations = annotations;
  if (verifiedAnnotationIds.size > 0 && annotationsRes) {
    try {
      await withLockedAnnotations(annotationsFile, async annotationsDoc => {
        for (const note of annotationsDoc.items ?? []) {
          if (!note || !verifiedAnnotationIds.has(note.id)) continue;
          note.status = 'resolved';
          note['x-verified'] = true;
        }
        nextAnnotations = annotationsDoc;
      });
    } catch (error) {
      if (error?.code !== 'FILE_MISSING') throw error;
    }
  }

  if (presenceHub && verifiedIds.length > 0) {
    reconcileZombiePresence(presenceHub, result.data);
  }

  const hydratedItems = hydrateItemsForView(result.data, nextAnnotations, { connectedAgents });
  return {
    projectId,
    verifiedIds,
    etag: result.etag,
    data: { ...result.data, items: hydratedItems },
    summary: summarizeView(hydratedItems, result.data.batches),
  };
}

export async function markChangeItemsHandled(opts = {}) {
  return runMarkChangeItemsHandled({ reject, assertSafeProjectDir, retryAtomicChanges, readOptionalDoc, syncCommentResolutions, readDeliveryReceipt, saveDeliveryReceipt, hydrateItemsForView, summarizeView }, opts);
}

/**
 * 撤回尚处于排队中（notified、未 ack）的直发或批量修改条目：
 * - 仅允许在 Agent 未接单前撤回，已 acked / done / verified 或 sending / unconfirmed 均拒绝；
 * - 若原批次仍有其余未接单条目，仅从 frozenItems 中安全摘除并重算 payloadHash；
 * - 若原批次已被全部撤空，将该批次标为 superseded（recalled_by_user）并同步本机账本。
 */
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

  const [annotationsRes, canvasRes] = await Promise.all([
    readOptionalDoc(annotationsFile),
    readOptionalDoc(canvasFile),
  ]);
  const annotations = annotationsRes?.data ?? null;
  const canvas = canvasRes?.data ?? null;
  const targetSet = new Set(itemIds);
  const recalledIds = [];
  let touchedBatches = [];

  const result = await saveChangesWithEtag({
    changesFile,
    projectId,
    expectedEtag,
    mutator: current => {
      recalledIds.length = 0;
      touchedBatches = [];
      const recovered = reconcileInFlightDoc(current, { serverInstanceId, now }).doc;
      const synced = syncDocumentWithAnnotations(recovered, { projectId, canvas, annotations, now });
      const byId = new Map(synced.items.map(item => [item.id, item]));
      const batchesById = new Map((synced.batches ?? []).map(batch => [batch.batchId, batch]));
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
        if (!batch) {
          reject(409, 'ITEM_NOT_QUEUED', `条目 ${id} 未关联可撤回的排队批次`);
        }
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

      const nextItems = synced.items.map(item => (
        targetSet.has(item.id) ? restoreItemFromNotSentBatch(item, now) : item
      ));

      const nextBatches = (synced.batches ?? []).map(batch => {
        const removedSet = recalledByBatch.get(batch.batchId);
        if (!removedSet) return batch;
        const remainingFrozen = (batch.frozenItems ?? []).filter(fi => !removedSet.has(fi.id));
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
        const nextSceneIds = Array.from(new Set(remainingFrozen.map(fi => fi.sceneId)));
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
    const existingReceipt = await readDeliveryReceipt({ projectDir: projectReal, profileDir, batchId: batch.batchId }).catch(() => null);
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
    }).catch(() => {});
  }

  const hydratedItems = hydrateItemsForView(result.data, annotations, { connectedAgents });
  const deliveries = await readAllDeliveryReceipts({ projectDir: projectReal, profileDir }).catch(() => ({}));
  try {
    if (presenceHub) {
      const liveAgents = presenceHub.snapshot?.()?.agents ?? [];
      for (const { batch, emptied } of touchedBatches) {
        if (!batch?.agentId) continue;
        const live = liveAgents.find(a => a.agentId === batch.agentId);
        if (!live || live.batchId !== batch.batchId) continue;
        if (emptied) {
          presenceHub.removeIfPresent?.(batch.agentId);
        } else {
          const liveById = new Map((result.data.items ?? []).map(item => [item.id, item]));
          const remainingItems = (batch.frozenItems ?? []).map(fi => {
            const item = liveById.get(fi.id);
            return {
              ...fi,
              status: item?.status ?? CHANGE_STATUS.NOTIFIED,
              legacyResolved: Boolean(item?.legacyResolved),
            };
          });
          const conn = connectedAgents.find(a => a.agentId === batch.agentId);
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
  } catch {}
  return {
    ok: true,
    statusCode: 200,
    projectId,
    recalledIds,
    etag: result.etag,
    boardOwners: derivePersistedBoardOwners({ doc: result.data, deliveries, hostAdapter }),
    data: { ...result.data, items: hydratedItems },
    summary: summarizeView(hydratedItems, result.data.batches),
  };
}


const { agentGetChanges, agentAckChanges, agentReportChanges } = createChangesMcpHandlers({
  reject,
  assertSafeProjectDir,
  assertProjectMatches,
  readSafeProfile,
  readOptionalDoc,
  emptyChangesDoc,
  retryAtomicChanges,
  attachSharedStyleGuidance,
  readBatchTimestamps,
  readBatchKey,
});

export { agentGetChanges, agentAckChanges, agentReportChanges };

const { readChangesJsonBody, parseChangesIfMatch, assertBrowserWriteAuthorized } = createChangesHttpHelpers({ reject });

export { readChangesJsonBody, parseChangesIfMatch, assertBrowserWriteAuthorized };

export const handleChangesRequest = createChangesHttpHandler({
  ChangesError,
  reject,
  readChangesJsonBody,
  parseChangesIfMatch,
  assertBrowserWriteAuthorized,
  loadChangeSheet,
  mutateChangeSheetDrafts,
  notifyChanges,
  retryBatchDelivery,
  supersedeUnconfirmedBatch,
  recallChangeItems,
  verifyChangeItems,
  markChangeItemsHandled,
});
