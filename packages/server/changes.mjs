import { createHash, randomUUID } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { patch, read, SCHEMA_VERSION, StoreError, validateDocument, write } from '@miyoo/schema';
import { projectIdFor, within } from './project-location.mjs';
import {
  canReplayHostDelivery,
  collectBoundAgents,
  createOrcaHostAdapter,
  formatWakeupBatchMessage,
  hashDeliveryPayload,
  readDeliveryReceipt,
  resolveBatchBinding,
  saveDeliveryReceipt,
} from './host-wakeup.mjs';

export const CHANGE_STATUS = Object.freeze({
  PENDING: 'pending',
  NOTIFIED: 'notified',
  ACKED: 'acked',
  DONE: 'done',
  VERIFIED: 'verified',
});

export const BATCH_STATUS = Object.freeze({
  PREPARING: 'preparing',
  NOTIFIED: 'notified',
  ACKED: 'acked',
  DONE: 'done',
  DELIVERY_FAILED: 'delivery_failed',
  UNCONFIRMED: 'unconfirmed',
  SUPERSEDED: 'superseded',
});

const MiB = 1024 ** 2;
const sceneIdPattern = /^[a-z][a-z0-9_-]{1,63}$/;
const projectIdPattern = /^(?!xn-)[a-z0-9]+(?:-[a-z0-9]+)*$/;
const forbiddenCanvasKeys = new Set([
  'command', 'cmd', 'shell', 'exec', 'url', 'webhook', 'webhookUrl',
  'credentials', 'token', 'password', 'secret', 'sessionId', 'orcaSessionId',
  'agentEndpoint', 'retryRequestId', 'requestId',
]);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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

export function commentItemKey(annotationId) {
  return `comment:${annotationId}`;
}

function annotationDigest(note) {
  return createHash('sha256').update(JSON.stringify({
    text: note.text ?? '',
    replies: Array.isArray(note['x-replies']) ? note['x-replies'] : [],
    attachments: Array.isArray(note['x-attachments']) ? note['x-attachments'] : [],
  })).digest('hex');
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

function buildSceneMap(canvas) {
  const map = new Map();
  for (const scene of canvas?.scenes ?? []) {
    if (scene?.id) map.set(scene.id, scene);
  }
  return map;
}

function syncDocumentWithAnnotations(doc, { projectId, canvas, annotations, now }) {
  const sceneMap = buildSceneMap(canvas);
  const existingItems = Array.isArray(doc.items) ? doc.items : [];
  const nextNonComments = [];
  const commentByAnnotationId = new Map();

  for (const item of existingItems) {
    if (!item || typeof item !== 'object') continue;
    if (item.kind === 'comment' && item.annotationId) {
      commentByAnnotationId.set(item.annotationId, item);
    } else {
      nextNonComments.push(item);
    }
  }

  const nextComments = [];
  for (const note of annotations?.items ?? []) {
    if (!note?.id || note.status === 'orphaned') continue;
    const id = commentItemKey(note.id);
    const existing = commentByAnnotationId.get(note.id);
    const board = sceneMap.get(note.scene);
    const serviceId = board?.source?.service ?? existing?.serviceId ?? null;
    const replies = Array.isArray(note['x-replies']) ? note['x-replies'] : [];
    const currentHash = annotationDigest(note);

    if (!existing) {
      const isLegacyResolved = note.status === 'resolved';
      nextComments.push({
        id,
        kind: 'comment',
        projectId,
        annotationId: note.id,
        sceneId: note.scene,
        sceneTitle: board?.title ?? note.sceneTitle ?? note.scene,
        route: note.route ?? board?.source?.path ?? '/',
        device: note.device ?? null,
        serviceId,
        selector: note['x-anchor']?.selector ?? '',
        elementText: note['x-anchor']?.text ?? '页面标注',
        elementKey: note['x-anchor']?.selector || note['x-anchor']?.text || `point:${note.id}`,
        point: note.point ?? null,
        anchor: note['x-anchor'] ?? null,
        legacyStatus: note.status ?? 'open',
        legacyResolved: isLegacyResolved,
        sourceHash: currentHash,
        syncedReplyCount: replies.length,
        status: CHANGE_STATUS.PENDING,
        revision: 1,
        deliveredRevision: 0,
        pendingDeliveredRevision: null,
        deliveredReplyCount: 0,
        hasUnverifiedFollowUp: false,
        activeBatchId: null,
        handledBy: null,
        agentSummary: '',
        createdAt: note.createdAt ?? now,
        updatedAt: note.createdAt ?? now,
        verifiedAt: null,
        verifiedBy: null,
      });
      continue;
    }

    const contentChanged = existing.sourceHash !== currentHash || (existing.syncedReplyCount ?? 0) !== replies.length;
    const hadDelivery = (existing.deliveredRevision ?? 0) > 0 || Boolean(existing.activeBatchId);
    const nextRevision = contentChanged ? (existing.revision ?? 1) + 1 : (existing.revision ?? 1);
    const nextFollowUp = contentChanged && hadDelivery
      ? true
      : Boolean(existing.hasUnverifiedFollowUp);
    let nextStatus = existing.status;
    if (contentChanged && (nextStatus === CHANGE_STATUS.VERIFIED || nextStatus === CHANGE_STATUS.DONE)) {
      nextStatus = CHANGE_STATUS.PENDING;
    }

    nextComments.push({
      ...existing,
      projectId,
      sceneId: note.scene,
      sceneTitle: board?.title ?? note.sceneTitle ?? existing.sceneTitle ?? note.scene,
      route: note.route ?? board?.source?.path ?? existing.route ?? '/',
      device: note.device ?? existing.device ?? null,
      serviceId: serviceId ?? existing.serviceId ?? null,
      selector: note['x-anchor']?.selector ?? existing.selector ?? '',
      elementText: note['x-anchor']?.text ?? existing.elementText ?? '页面标注',
      point: note.point ?? existing.point ?? null,
      anchor: note['x-anchor'] ?? existing.anchor ?? null,
      legacyStatus: note.status ?? 'open',
      legacyResolved: contentChanged ? false : Boolean(existing.legacyResolved),
      sourceHash: currentHash,
      syncedReplyCount: replies.length,
      status: nextStatus,
      revision: nextRevision,
      hasUnverifiedFollowUp: nextFollowUp,
      updatedAt: contentChanged ? now : (existing.updatedAt ?? now),
      verifiedAt: nextStatus === CHANGE_STATUS.VERIFIED ? existing.verifiedAt ?? null : null,
      verifiedBy: nextStatus === CHANGE_STATUS.VERIFIED ? existing.verifiedBy ?? null : null,
    });
  }

  return {
    ...doc,
    schema: SCHEMA_VERSION,
    projectId,
    items: [...nextNonComments, ...nextComments],
    batches: Array.isArray(doc.batches) ? doc.batches : [],
  };
}

function hydrateItemsForView(doc, annotations) {
  const noteById = new Map((annotations?.items ?? []).map(note => [note.id, note]));
  return (doc.items ?? []).map(item => {
    if (item.kind !== 'comment') return { ...item };
    const note = noteById.get(item.annotationId);
    if (!note) return { ...item, text: '', author: null, attachments: [], replies: [] };
    return {
      ...item,
      text: note.text,
      author: note.author ?? '未署名',
      authorAvatar: note['x-author-avatar'] ?? null,
      attachments: Array.isArray(note['x-attachments']) ? note['x-attachments'] : [],
      replies: Array.isArray(note['x-replies']) ? note['x-replies'] : [],
      legacyStatus: note.status ?? item.legacyStatus ?? 'open',
    };
  });
}

function selectDeliverableItems(items = []) {
  const openItems = items.filter(item => item && !item.legacyResolved && item.status !== CHANGE_STATUS.VERIFIED);
  return openItems.filter(item => {
    const rev = item.revision ?? 1;
    const pendingRev = item.pendingDeliveredRevision ?? 0;
    const deliveredRev = item.deliveredRevision ?? 0;
    if (item.activeBatchId && pendingRev >= rev && !item.hasUnverifiedFollowUp) {
      return false;
    }
    if (item.status === CHANGE_STATUS.PENDING) return true;
    if (item.hasUnverifiedFollowUp) return true;
    return rev > deliveredRev && rev > pendingRev;
  });
}

function summarizeView(items = [], batches = []) {
  const active = items.filter(item => !item.legacyResolved);
  const legacy = items.filter(item => item.legacyResolved && item.status !== CHANGE_STATUS.VERIFIED);
  const open = active.filter(item => item.status !== CHANGE_STATUS.VERIFIED);
  const counts = {
    total: active.length,
    remaining: open.length,
    pending: 0,
    notified: 0,
    acked: 0,
    done: 0,
    verified: active.filter(item => item.status === CHANGE_STATUS.VERIFIED).length,
    legacy: legacy.length,
  };
  for (const item of open) {
    if (item.status === CHANGE_STATUS.PENDING) counts.pending += 1;
    else if (item.status === CHANGE_STATUS.NOTIFIED) counts.notified += 1;
    else if (item.status === CHANGE_STATUS.ACKED) counts.acked += 1;
    else if (item.status === CHANGE_STATUS.DONE) counts.done += 1;
  }
  const deliverable = selectDeliverableItems(items);
  const latestBatch = batches.at(-1) ?? null;
  return {
    ...counts,
    deliverableCount: deliverable.length,
    latestBatch: latestBatch
      ? {
          batchId: latestBatch.batchId,
          status: latestBatch.status,
          deliveryState: latestBatch.deliveryState ?? latestBatch.status,
          agentId: latestBatch.agentId ?? null,
          agentLabel: latestBatch.agentLabel ?? null,
          hasHostReceipt: Boolean(latestBatch.hasHostReceipt),
          errorReason: latestBatch.errorReason ?? null,
          errorMessage: latestBatch.errorMessage ?? null,
          updatedAt: latestBatch.updatedAt,
        }
      : null,
  };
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

function makeFrozenSnapshotItem(item, hydratedAnnotationsById) {
  const base = {
    id: item.id,
    kind: item.kind,
    revision: item.revision ?? 1,
    sceneId: item.sceneId,
    sceneTitle: item.sceneTitle ?? item.sceneId,
    route: item.route ?? '/',
    serviceId: item.serviceId ?? null,
    selector: item.selector ?? null,
    elementText: item.elementText ?? null,
    point: item.point ?? null,
    anchor: item.anchor ?? null,
  };
  if (item.kind === 'style') {
    return {
      ...base,
      prop: item.prop,
      label: item.label ?? item.prop,
      before: item.before ?? null,
      after: item.after ?? null,
      token: item.token ?? null,
      note: item.note ?? '',
    };
  }
  if (item.kind === 'comment') {
    const note = hydratedAnnotationsById.get(item.annotationId);
    const rawReplies = Array.isArray(note?.['x-replies']) ? note['x-replies'] : [];
    const rawAtts = Array.isArray(note?.['x-attachments']) ? note['x-attachments'] : [];
    return {
      ...base,
      annotationId: item.annotationId,
      text: note?.text ?? '',
      author: note?.author ?? null,
      attachments: rawAtts.map(sanitizeAttachmentSummary).filter(Boolean),
      replyCount: rawReplies.length,
      replies: rawReplies.map(reply => ({
        id: reply.id,
        author: reply.author ?? null,
        text: reply.text ?? '',
        createdAt: reply.createdAt ?? null,
        attachments: (Array.isArray(reply['x-attachments']) ? reply['x-attachments'] : [])
          .map(sanitizeAttachmentSummary)
          .filter(Boolean),
      })),
    };
  }
  return {
    ...base,
    note: item.note ?? '',
    customPayload: isObject(item.customPayload) ? structuredClone(item.customPayload) : null,
  };
}

/**
 * 读取统一修改单视图（合并 annotations.json 实时原文/附件/回复及本机绑定状态摘要）。
 */
export async function loadChangeSheet({ projectDir, profileDir } = {}) {
  const { projectReal, projectId, changesFile, annotationsFile, canvasFile } = await assertSafeProjectDir(projectDir);
  const [changesRes, annotationsRes, canvasRes, profile] = await Promise.all([
    readOptionalDoc(changesFile),
    readOptionalDoc(annotationsFile),
    readOptionalDoc(canvasFile),
    readSafeProfile({ projectReal, profileDir, projectId }),
  ]);
  const rawDoc = changesRes?.data ?? emptyChangesDoc(projectId);
  if (rawDoc.projectId !== projectId) {
    reject(403, 'PROJECT_MISMATCH', 'changes.json 所属项目与工作区不一致');
  }
  const reconciled = syncDocumentWithAnnotations(rawDoc, {
    projectId,
    canvas: canvasRes?.data ?? null,
    annotations: annotationsRes?.data ?? null,
    now: new Date().toISOString(),
  });
  const items = hydrateItemsForView(reconciled, annotationsRes?.data ?? null);
  const deliverable = selectDeliverableItems(items);
  const binding = deliverable.length
    ? resolveBatchBinding({ profile, projectId, items: deliverable })
    : resolveBatchBinding({ profile, projectId, items: items.slice(0, 1) });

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
    bindingSummary: binding.ok
      ? { bound: true, agentId: binding.agentId, agentLabel: binding.agentLabel, host: binding.host }
      : { bound: false, reason: binding.reason, message: binding.message },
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
    const { sceneId, selector, changes, note, device, route, serviceId, sceneTitle, elementText, tag } = body;
    if (typeof sceneId !== 'string' || !sceneIdPattern.test(sceneId)) {
      reject(422, 'PATCH_INVALID', 'sceneId 无效');
    }
    if (typeof selector !== 'string' || !selector.trim()) {
      reject(422, 'PATCH_INVALID', 'selector 不能为空');
    }
    if (!Array.isArray(changes) || !changes.length) {
      reject(422, 'PATCH_INVALID', 'changes 必须是非空样式属性数组');
    }
    const scene = sceneMap.get(sceneId);
    const resolvedServiceId = serviceId ?? scene?.source?.service ?? null;
    if (resolvedServiceId !== null && (typeof resolvedServiceId !== 'string' || !projectIdPattern.test(resolvedServiceId))) {
      reject(422, 'PATCH_INVALID', 'serviceId 格式无效');
    }

    const byId = new Map(items.map((item, idx) => [item.id, idx]));
    for (const change of changes) {
      if (!isObject(change) || typeof change.prop !== 'string' || !change.prop.trim()) {
        reject(422, 'PATCH_INVALID', '样式条目缺少 prop');
      }
      const id = styleItemKey(sceneId, selector, change.prop);
      const existingIdx = byId.get(id);
      const existing = existingIdx !== undefined ? items[existingIdx] : null;
      const before = existing ? existing.before : (change.before ?? null);
      const after = change.after ?? null;
      const token = change.token ?? null;
      const reverted = after === before && !token;

      if (existing) {
        const unpublished = existing.status === CHANGE_STATUS.PENDING && (existing.deliveredRevision ?? 0) === 0;
        if (reverted && unpublished) {
          items.splice(existingIdx, 1);
          byId.clear();
          items.forEach((entry, idx) => byId.set(entry.id, idx));
          continue;
        }
        const nextNote = note !== undefined ? String(note) : (existing.note ?? '');
        const changed = existing.after !== after || existing.token !== token || (existing.note ?? '') !== nextNote;
        const nextRevision = changed ? (existing.revision ?? 1) + 1 : (existing.revision ?? 1);
        const hadDelivery = (existing.deliveredRevision ?? 0) > 0 || Boolean(existing.activeBatchId);
        const nextFollowUp = changed && hadDelivery ? true : Boolean(existing.hasUnverifiedFollowUp);
        const nextStatus = changed && (existing.status === CHANGE_STATUS.VERIFIED || existing.status === CHANGE_STATUS.DONE)
          ? CHANGE_STATUS.PENDING
          : existing.status;

        items[existingIdx] = {
          ...existing,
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
        byId.set(id, items.length - 1);
      }
    }
    return { ...doc, items };
  }

  if (op === 'deleteStyleDraft') {
    if (typeof body.id !== 'string' || !body.id) reject(422, 'PATCH_INVALID', '缺少条目 id');
    const idx = items.findIndex(item => item.id === body.id);
    if (idx < 0) reject(404, 'ITEM_NOT_FOUND', '待删除条目不存在');
    const item = items[idx];
    if (item.kind !== 'style' || item.status !== CHANGE_STATUS.PENDING || (item.deliveredRevision ?? 0) > 0 || item.activeBatchId) {
      reject(409, 'DRAFT_LOCKED', '仅未发出的样式草稿可直接撤销删除');
    }
    items.splice(idx, 1);
    return { ...doc, items };
  }

  if (op === 'reopen') {
    if (typeof body.id !== 'string' || !body.id) reject(422, 'PATCH_INVALID', '缺少条目 id');
    const idx = items.findIndex(item => item.id === body.id);
    if (idx < 0) reject(404, 'ITEM_NOT_FOUND', '要重新纳入的条目不存在');
    items[idx] = {
      ...items[idx],
      legacyResolved: false,
      status: CHANGE_STATUS.PENDING,
      revision: (items[idx].revision ?? 1) + 1,
      updatedAt: now,
      verifiedAt: null,
      verifiedBy: null,
    };
    return { ...doc, items };
  }

  reject(422, 'PATCH_INVALID', '不支持的修改单草稿操作');
}

/**
 * 画布端修改单草稿更新（需要匹配的 Origin 与 If-Match ETag）。
 * 绝不允许通过草稿接口伪造 verified/acked/done 或篡改交付批次。
 */
export async function mutateChangeSheetDrafts({ projectDir, profileDir, expectedEtag, body, now = new Date().toISOString() }) {
  assertNoForbiddenCanvasFields(body);
  if (Object.hasOwn(body, 'status') || Object.hasOwn(body, 'batches') || Object.hasOwn(body, 'deliveredRevision')) {
    reject(403, 'STATUS_FORBIDDEN', '草稿接口禁止直接修改核验或交付状态');
  }
  const { projectReal, projectId, changesFile, annotationsFile, canvasFile } = await assertSafeProjectDir(projectDir);
  assertProjectMatches(body.projectId, projectId);

  const [annotationsRes, canvasRes] = await Promise.all([
    readOptionalDoc(annotationsFile),
    readOptionalDoc(canvasFile),
  ]);
  const canvas = canvasRes?.data ?? null;
  const annotations = annotationsRes?.data ?? null;

  const result = await saveChangesWithEtag({
    changesFile,
    projectId,
    expectedEtag,
    mutator: current => {
      const synced = syncDocumentWithAnnotations(current, { projectId, canvas, annotations, now });
      return applyDraftOperation(synced, body, { projectId, canvas, now });
    },
  });

  const hydratedItems = hydrateItemsForView(result.data, annotations);
  await readSafeProfile({ projectReal, profileDir, projectId });
  return {
    projectId,
    etag: result.etag,
    data: { ...result.data, items: hydratedItems },
    summary: summarizeView(hydratedItems, result.data.batches),
  };
}

/**
 * 冻结待改项与新补评并经受支持的本地宿主通道主动通知绑定 Agent：
 * - 先持久化批次与冻结快照；
 * - 首次调用严禁传 --retry-request；
 * - 仅将宿主返回的真实 requestId 写入本机 profileDir 回执账本；
 * - 区分 failed_not_sent（未发出）与 notified_unconfirmed（已通知未确认）。
 */
export async function notifyChanges({
  projectDir,
  profileDir,
  body = {},
  hostAdapter = createOrcaHostAdapter(),
  caller = 'miyoo-server',
  now = new Date().toISOString(),
} = {}) {
  assertNoForbiddenCanvasFields(body);
  const allowedBodyKeys = new Set(['projectId', 'serviceId', 'sceneIds', 'itemIds', 'now']);
  for (const key of Object.keys(body)) {
    if (!allowedBodyKeys.has(key)) reject(422, 'PATCH_INVALID', `通知参数无效：${key}`);
  }
  const { projectReal, projectId, changesFile, annotationsFile, canvasFile } = await assertSafeProjectDir(projectDir);
  assertProjectMatches(body.projectId, projectId);
  const profile = await readSafeProfile({ projectReal, profileDir, projectId });

  if (body.serviceId !== undefined && body.serviceId !== null && (typeof body.serviceId !== 'string' || !projectIdPattern.test(body.serviceId))) {
    reject(422, 'PATCH_INVALID', 'serviceId 格式无效');
  }
  if (body.sceneIds !== undefined && (!Array.isArray(body.sceneIds) || body.sceneIds.some(id => typeof id !== 'string' || !sceneIdPattern.test(id)))) {
    reject(422, 'PATCH_INVALID', 'sceneIds 格式无效');
  }
  if (body.itemIds !== undefined && (!Array.isArray(body.itemIds) || body.itemIds.some(id => typeof id !== 'string' || !id.length))) {
    reject(422, 'PATCH_INVALID', 'itemIds 格式无效');
  }

  let preparedBatch = null;
  let routing = null;
  let messageText = '';

  await retryAtomicChanges({
    changesFile,
    projectId,
    mutator: async current => {
      const [annotationsRes, canvasRes] = await Promise.all([
        readOptionalDoc(annotationsFile),
        readOptionalDoc(canvasFile),
      ]);
      const canvas = canvasRes?.data ?? null;
      const annotations = annotationsRes?.data ?? null;
      const noteById = new Map((annotations?.items ?? []).map(note => [note.id, note]));

      const synced = syncDocumentWithAnnotations(current, { projectId, canvas, annotations, now });
      if (synced.batches.some(batch => batch.status === BATCH_STATUS.PREPARING)) {
        reject(409, 'IN_FLIGHT', '已有通知请求正在发送中，请勿重复点击');
      }

      let deliverable = selectDeliverableItems(synced.items);
      if (body.serviceId) {
        deliverable = deliverable.filter(item => item.serviceId === body.serviceId);
      }
      if (body.sceneIds?.length) {
        const sceneSet = new Set(body.sceneIds);
        deliverable = deliverable.filter(item => sceneSet.has(item.sceneId));
      }
      if (body.itemIds?.length) {
        const itemSet = new Set(body.itemIds);
        deliverable = deliverable.filter(item => itemSet.has(item.id));
      }

      if (!deliverable.length) {
        const pendingUnconfirmed = synced.batches.find(batch => batch.status === BATCH_STATUS.UNCONFIRMED);
        if (pendingUnconfirmed) {
          reject(409, 'UNCONFIRMED_BATCH_PENDING', '存在未确认回执的派单批次，请使用重试/核对而非重复派发新单', {
            batchId: pendingUnconfirmed.batchId,
          });
        }
        reject(422, 'EMPTY_DELIVERY', '当前没有需要通知的新增修改或新补评');
      }

      routing = resolveBatchBinding({
        profile,
        projectId,
        items: deliverable,
        serviceId: body.serviceId ?? null,
      });
      if (!routing.ok) {
        reject(422, routing.reason.toUpperCase(), routing.message, {
          reason: routing.reason,
          deliveryState: 'failed_not_sent',
        });
      }

      const batchId = `batch-${randomUUID().slice(0, 12)}`;
      const frozenItems = deliverable.map(item => makeFrozenSnapshotItem(item, noteById));
      const payloadHash = hashDeliveryPayload({
        projectId,
        agentId: routing.agentId,
        frozenItems,
      });
      messageText = formatWakeupBatchMessage({
        projectId,
        projectName: profile?.name ?? canvas?.title ?? null,
        batchId,
        agentId: routing.agentId,
        itemCount: frozenItems.length,
      });

      const targetIds = new Set(deliverable.map(item => item.id));
      const sceneIds = Array.from(new Set(deliverable.map(item => item.sceneId)));
      preparedBatch = {
        batchId,
        projectId,
        agentId: routing.agentId,
        agentLabel: routing.agentLabel,
        serviceId: body.serviceId ?? deliverable[0]?.serviceId ?? null,
        sceneIds,
        status: BATCH_STATUS.PREPARING,
        payloadHash,
        deliveryState: 'preparing',
        errorReason: null,
        errorMessage: null,
        hasHostReceipt: false,
        frozenAt: now,
        updatedAt: now,
        ackedAt: null,
        reportedAt: null,
        frozenItems,
      };

      return {
        ...synced,
        items: synced.items.map(item => (
          targetIds.has(item.id)
            ? {
                ...item,
                status: CHANGE_STATUS.NOTIFIED,
                activeBatchId: batchId,
                pendingDeliveredRevision: item.revision ?? 1,
                hasUnverifiedFollowUp: false,
                updatedAt: now,
              }
            : item
        )),
        batches: [...synced.batches, preparedBatch],
      };
    },
  });

  // 持久化工单批次后再调用本机宿主通道（先 inspect，再初次发送且严格不传 --retry-request）。
  let hostResult;
  if (typeof hostAdapter.inspectSession === 'function') {
    const preflight = await hostAdapter.inspectSession({
      sessionId: routing.sessionId,
      environment: routing.environment,
    });
    if (preflight && !preflight.ok) {
      hostResult = preflight;
    }
  }
  if (!hostResult) {
    hostResult = await hostAdapter.send({
      sessionId: routing.sessionId,
      text: messageText,
      environment: routing.environment,
      now: Boolean(body.now ?? routing.now),
      retryRequestId: null,
    });
  }

  const settleNow = new Date().toISOString();
  if (hostResult.ok) {
    await saveDeliveryReceipt({
      projectDir: projectReal,
      profileDir,
      projectId,
      receipt: {
        batchId: preparedBatch.batchId,
        caller,
        host: routing.host,
        sessionId: routing.sessionId,
        agentId: routing.agentId,
        payloadHash: preparedBatch.payloadHash,
        requestId: hostResult.requestId,
        state: 'notified',
        createdAt: preparedBatch.frozenAt,
        updatedAt: settleNow,
      },
    });
  } else if (hostResult.unconfirmed) {
    await saveDeliveryReceipt({
      projectDir: projectReal,
      profileDir,
      projectId,
      receipt: {
        batchId: preparedBatch.batchId,
        caller,
        host: routing.host,
        sessionId: routing.sessionId,
        agentId: routing.agentId,
        payloadHash: preparedBatch.payloadHash,
        requestId: hostResult.requestId ?? null,
        state: 'unconfirmed',
        errorReason: hostResult.reason ?? 'unconfirmed',
        createdAt: preparedBatch.frozenAt,
        updatedAt: settleNow,
      },
    });
  }

  const finalSaved = await retryAtomicChanges({
    changesFile,
    projectId,
    mutator: current => {
      const batches = (current.batches ?? []).map(batch => {
        if (batch.batchId !== preparedBatch.batchId) return batch;
        // 若真实 Agent 已在慢速宿主回执返回前抢先接单/回执，不倒退其进展。
        if ([BATCH_STATUS.ACKED, BATCH_STATUS.DONE].includes(batch.status)) {
          return { ...batch, hasHostReceipt: hostResult.ok ? true : batch.hasHostReceipt };
        }
        if (hostResult.ok) {
          return {
            ...batch,
            status: BATCH_STATUS.NOTIFIED,
            deliveryState: 'notified',
            hasHostReceipt: true,
            errorReason: null,
            errorMessage: null,
            updatedAt: settleNow,
          };
        }
        if (hostResult.unconfirmed) {
          return {
            ...batch,
            status: BATCH_STATUS.UNCONFIRMED,
            deliveryState: 'notified_unconfirmed',
            hasHostReceipt: Boolean(hostResult.requestId),
            errorReason: hostResult.reason ?? 'unconfirmed',
            errorMessage: hostResult.message ?? '已发送至宿主但未收到可确认回执',
            updatedAt: settleNow,
          };
        }
        return {
          ...batch,
          status: BATCH_STATUS.DELIVERY_FAILED,
          deliveryState: 'failed_not_sent',
          hasHostReceipt: false,
          errorReason: hostResult.reason ?? 'delivery_failed',
          errorMessage: hostResult.message ?? '通知未能发出，原修改单已保留',
          updatedAt: settleNow,
        };
      });

      const items = hostResult.definiteNotSent
        ? (current.items ?? []).map(item => {
            if (item.activeBatchId !== preparedBatch.batchId) return item;
            const rev = item.revision ?? 1;
            const delivered = item.deliveredRevision ?? 0;
            const restoreDone = delivered > 0 && delivered >= rev && !item.hasUnverifiedFollowUp;
            return {
              ...item,
              status: restoreDone ? CHANGE_STATUS.DONE : CHANGE_STATUS.PENDING,
              activeBatchId: null,
              pendingDeliveredRevision: null,
              hasUnverifiedFollowUp: (item.hasUnverifiedFollowUp || (delivered > 0 && rev > delivered)),
              updatedAt: settleNow,
            };
          })
        : current.items;

      return { ...current, items, batches };
    },
  });

  const annotationsRes = await readOptionalDoc(annotationsFile);
  const hydratedItems = hydrateItemsForView(finalSaved.data, annotationsRes?.data ?? null);
  const finalBatch = finalSaved.data.batches.find(b => b.batchId === preparedBatch.batchId);

  return {
    ok: finalBatch.status === BATCH_STATUS.NOTIFIED || finalBatch.status === BATCH_STATUS.ACKED || finalBatch.status === BATCH_STATUS.DONE,
    statusCode: hostResult.ok ? 200 : (hostResult.unconfirmed ? 202 : 502),
    projectId,
    batchId: preparedBatch.batchId,
    deliveryState: finalBatch.deliveryState,
    reason: finalBatch.errorReason,
    message: finalBatch.errorMessage || `已通过 ${routing.host} 唤醒 ${routing.agentLabel}，等待 MCP 接单`,
    etag: finalSaved.etag,
    batch: finalBatch,
    data: { ...finalSaved.data, items: hydratedItems },
    summary: summarizeView(hydratedItems, finalSaved.data.batches),
  };
}

/**
 * 幂等重试 / 重放已有批次：
 * - 仅当同调用方、同宿主、同会话目标、同载荷摘要且本机保存了真实 requestId 时才传 --retry-request；
 * - 若原批次未确认且缺失 requestId 或回执过期/目标变更，拒绝盲发第二条消息。
 */
export async function retryBatchDelivery({
  projectDir,
  profileDir,
  body = {},
  hostAdapter = createOrcaHostAdapter(),
  caller = 'miyoo-server',
  now = new Date().toISOString(),
} = {}) {
  assertNoForbiddenCanvasFields(body);
  const { projectId: reqProjectId, batchId } = body;
  if (typeof batchId !== 'string' || !batchId.trim()) {
    reject(422, 'PATCH_INVALID', '重试需要指定 batchId');
  }

  const { projectReal, projectId, changesFile, annotationsFile, canvasFile } = await assertSafeProjectDir(projectDir);
  assertProjectMatches(reqProjectId, projectId);
  const profile = await readSafeProfile({ projectReal, profileDir, projectId });

  const [changesRes, canvasRes] = await Promise.all([
    readOptionalDoc(changesFile),
    readOptionalDoc(canvasFile),
  ]);
  if (!changesRes) reject(404, 'BATCH_NOT_FOUND', '修改单不存在');
  const batch = (changesRes.data.batches ?? []).find(b => b.batchId === batchId);
  if (!batch) reject(404, 'BATCH_NOT_FOUND', `找不到批次：${batchId}`);

  if (batch.status === BATCH_STATUS.NOTIFIED || batch.status === BATCH_STATUS.ACKED || batch.status === BATCH_STATUS.DONE) {
    return {
      ok: true,
      idempotent: true,
      statusCode: 200,
      projectId,
      batchId,
      deliveryState: batch.deliveryState ?? batch.status,
      etag: changesRes.etag,
      batch,
      message: '批次已确认送达，无需重复发送',
    };
  }
  if (![BATCH_STATUS.UNCONFIRMED, BATCH_STATUS.DELIVERY_FAILED].includes(batch.status)) {
    reject(409, 'BATCH_NOT_RETRYABLE', `当前批次状态 (${batch.status}) 不支持重试`);
  }

  const routing = resolveBatchBinding({
    profile,
    projectId,
    items: batch.frozenItems ?? [],
    serviceId: batch.serviceId ?? null,
  });
  if (!routing.ok) {
    reject(422, routing.reason.toUpperCase(), routing.message, { reason: routing.reason });
  }
  if (routing.agentId !== batch.agentId) {
    reject(409, 'REPLAY_TARGET_MISMATCH', '当前绑定 Agent 已变化，禁止向新目标重放旧批次');
  }

  const receipt = await readDeliveryReceipt({ projectDir: projectReal, profileDir, batchId });
  let retryRequestId = null;

  if (batch.status === BATCH_STATUS.UNCONFIRMED) {
    if (!canReplayHostDelivery(receipt, {
      caller,
      host: routing.host,
      sessionId: routing.sessionId,
      payloadHash: batch.payloadHash,
    })) {
      const reason = receipt?.state === 'receipt_expired'
        ? 'receipt_expired'
        : (receipt?.requestId ? 'replay_mismatch' : 'receipt_missing');
      reject(409, reason.toUpperCase(), '缺少同调用方/同目标/同内容的有效宿主 requestId 回执，已阻止盲重发第二条消息', {
        reason,
        deliveryState: 'notified_unconfirmed',
        batchId,
      });
    }
    retryRequestId = receipt.requestId;
  } else {
    // failed_not_sent：确认先前未曾发出，可安全重新进入初始无 --retry-request 发送；但先锁定批次状态防止并发重放。
    await retryAtomicChanges({
      changesFile,
      projectId,
      mutator: current => {
        const targetIds = new Set((batch.frozenItems ?? []).map(fi => fi.id));
        const frozenRevisionById = new Map((batch.frozenItems ?? []).map(fi => [fi.id, fi.revision]));
        return {
          ...current,
          items: (current.items ?? []).map(item => {
            if (!targetIds.has(item.id) || item.status === CHANGE_STATUS.VERIFIED) return item;
            if ((item.revision ?? 1) !== frozenRevisionById.get(item.id)) {
              reject(409, 'BATCH_SUPERSEDED', '原条目已发生新修改，请重新发起通知而非重试旧批次');
            }
            return {
              ...item,
              status: CHANGE_STATUS.NOTIFIED,
              activeBatchId: batchId,
              pendingDeliveredRevision: item.revision ?? 1,
              updatedAt: now,
            };
          }),
          batches: (current.batches ?? []).map(b => (b.batchId === batchId
            ? { ...b, status: BATCH_STATUS.PREPARING, deliveryState: 'preparing', updatedAt: now }
            : b)),
        };
      },
    });
  }

  const messageText = formatWakeupBatchMessage({
    projectId,
    projectName: profile?.name ?? canvasRes?.data?.title ?? null,
    batchId,
    agentId: routing.agentId,
    itemCount: (batch.frozenItems ?? []).length,
  });

  const hostResult = await hostAdapter.send({
    sessionId: routing.sessionId,
    text: messageText,
    environment: routing.environment,
    now: Boolean(body.now ?? routing.now),
    retryRequestId,
  });

  const settleNow = new Date().toISOString();
  if (hostResult.ok) {
    await saveDeliveryReceipt({
      projectDir: projectReal,
      profileDir,
      projectId,
      receipt: {
        batchId,
        caller,
        host: routing.host,
        sessionId: routing.sessionId,
        agentId: routing.agentId,
        payloadHash: batch.payloadHash,
        requestId: hostResult.requestId,
        state: 'notified',
        createdAt: receipt?.createdAt ?? batch.frozenAt,
        updatedAt: settleNow,
      },
    });
  } else if (hostResult.unconfirmed || hostResult.receiptExpired) {
    await saveDeliveryReceipt({
      projectDir: projectReal,
      profileDir,
      projectId,
      receipt: {
        ...(receipt ?? {
          batchId,
          caller,
          host: routing.host,
          sessionId: routing.sessionId,
          agentId: routing.agentId,
          payloadHash: batch.payloadHash,
          createdAt: batch.frozenAt,
        }),
        requestId: hostResult.receiptExpired ? receipt?.requestId ?? null : (hostResult.requestId ?? receipt?.requestId ?? null),
        state: hostResult.receiptExpired ? 'receipt_expired' : 'unconfirmed',
        errorReason: hostResult.reason ?? 'unconfirmed',
        updatedAt: settleNow,
      },
    });
  }

  const saved = await retryAtomicChanges({
    changesFile,
    projectId,
    mutator: current => ({
      ...current,
      items: hostResult.definiteNotSent
        ? (current.items ?? []).map(item => (item.activeBatchId === batchId
            ? { ...item, status: CHANGE_STATUS.PENDING, activeBatchId: null, pendingDeliveredRevision: null, updatedAt: settleNow }
            : item))
        : current.items,
      batches: (current.batches ?? []).map(b => {
        if (b.batchId !== batchId) return b;
        if ([BATCH_STATUS.ACKED, BATCH_STATUS.DONE].includes(b.status)) return b;
        if (hostResult.ok) {
          return {
            ...b,
            status: BATCH_STATUS.NOTIFIED,
            deliveryState: 'notified',
            hasHostReceipt: true,
            errorReason: null,
            errorMessage: null,
            updatedAt: settleNow,
          };
        }
        if (hostResult.unconfirmed || hostResult.receiptExpired) {
          return {
            ...b,
            status: BATCH_STATUS.UNCONFIRMED,
            deliveryState: 'notified_unconfirmed',
            errorReason: hostResult.reason ?? 'unconfirmed',
            errorMessage: hostResult.message ?? '重试重放仍未确认回执',
            updatedAt: settleNow,
          };
        }
        return {
          ...b,
          status: BATCH_STATUS.DELIVERY_FAILED,
          deliveryState: 'failed_not_sent',
          hasHostReceipt: false,
          errorReason: hostResult.reason ?? 'delivery_failed',
          errorMessage: hostResult.message ?? '重试仍未发出',
          updatedAt: settleNow,
        };
      }),
    }),
  });

  const annotationsRes = await readOptionalDoc(annotationsFile);
  const hydratedItems = hydrateItemsForView(saved.data, annotationsRes?.data ?? null);
  const updatedBatch = saved.data.batches.find(b => b.batchId === batchId);

  return {
    ok: updatedBatch.status === BATCH_STATUS.NOTIFIED,
    statusCode: hostResult.ok ? 200 : (hostResult.unconfirmed || hostResult.receiptExpired ? 409 : 502),
    projectId,
    batchId,
    deliveryState: updatedBatch.deliveryState,
    reason: updatedBatch.errorReason,
    message: updatedBatch.errorMessage || '批次已确认送达',
    etag: saved.etag,
    batch: updatedBatch,
    data: { ...saved.data, items: hydratedItems },
    summary: summarizeView(hydratedItems, saved.data.batches),
  };
}

/**
 * 人工验证专属接口（仅限画布同源浏览器调用，MCP Agent 工具不可触发）。
 */
export async function verifyChangeItems({
  projectDir,
  profileDir,
  expectedEtag,
  body = {},
  now = new Date().toISOString(),
} = {}) {
  assertNoForbiddenCanvasFields(body);
  const { projectId: reqProjectId, itemIds, verifiedBy = 'user' } = body;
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

  const result = await saveChangesWithEtag({
    changesFile,
    projectId,
    expectedEtag,
    mutator: current => {
      const synced = syncDocumentWithAnnotations(current, { projectId, canvas, annotations, now });
      const byId = new Map(synced.items.map(item => [item.id, item]));
      for (const targetId of idSet) {
        const item = byId.get(targetId);
        if (!item) reject(404, 'ITEM_NOT_FOUND', `找不到待验证条目：${targetId}`);
        if (item.status === CHANGE_STATUS.VERIFIED) continue;
        if (item.status !== CHANGE_STATUS.DONE || item.hasUnverifiedFollowUp || (item.revision ?? 1) > (item.deliveredRevision ?? 0)) {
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
          verifiedAt: item.verifiedAt ?? now,
          verifiedBy: String(verifiedBy).slice(0, 64),
          updatedAt: now,
        };
      });
      return { ...synced, items: nextItems };
    },
  });

  const hydratedItems = hydrateItemsForView(result.data, annotations);
  return {
    projectId,
    verifiedIds,
    etag: result.etag,
    data: { ...result.data, items: hydratedItems },
    summary: summarizeView(hydratedItems, result.data.batches),
  };
}

function assertAuthorizedBoundAgent({ profile, projectId, requestedProjectId, agentId }) {
  assertProjectMatches(requestedProjectId, projectId);
  if (typeof agentId !== 'string' || !agentId.trim()) {
    reject(403, 'AGENT_REQUIRED', '必须提供明确的已绑定 agentId');
  }
  const collected = collectBoundAgents({ profile, projectId });
  if (!collected.ok) {
    reject(403, collected.reason.toUpperCase(), collected.message);
  }
  const bound = collected.agents.get(agentId);
  if (!bound) {
    reject(403, 'AGENT_UNBOUND', `Agent "${agentId}" 未绑定到当前项目 (${projectId})，拒绝越权读取或回执`);
  }
  if (!bound.ok) {
    reject(403, bound.reason.toUpperCase(), bound.message);
  }
  return bound;
}

/**
 * MCP 工具：miyoo_get_changes
 * 仅允许绑定到当前项目的聊天 Agent 读取已冻结并通知的批次快照；绝不返回未送出草稿或通知后的新编辑/新回复。
 */
export async function agentGetChanges({ projectDir, profileDir, agentId, projectId: reqProjectId, batchId } = {}) {
  const { projectReal, projectId, changesFile } = await assertSafeProjectDir(projectDir);
  const profile = await readSafeProfile({ projectReal, profileDir, projectId });
  const bound = assertAuthorizedBoundAgent({ profile, projectId, requestedProjectId: reqProjectId, agentId });

  const changesRes = await readOptionalDoc(changesFile);
  const doc = changesRes?.data ?? emptyChangesDoc(projectId);
  if (doc.projectId !== projectId) {
    reject(403, 'PROJECT_MISMATCH', '修改单 projectId 与当前工作区不一致');
  }

  const readableStatuses = new Set([BATCH_STATUS.NOTIFIED, BATCH_STATUS.ACKED, BATCH_STATUS.UNCONFIRMED, BATCH_STATUS.DONE]);
  if (batchId !== undefined) {
    const batch = (doc.batches ?? []).find(entry => entry.batchId === batchId);
    if (!batch) {
      reject(404, 'BATCH_NOT_FOUND', `找不到冻结批次 ${batchId}（请确认已点击「通知 Agent 修改」）`);
    }
    if (batch.agentId !== bound.agentId) {
      reject(403, 'AGENT_MISMATCH', `批次 ${batchId} 归属其他已绑定 Agent，拒绝跨目标读取`);
    }
    if (!readableStatuses.has(batch.status)) {
      reject(409, 'BATCH_NOT_DISPATCHED', `批次 ${batchId} 状态为 ${batch.status}，未送出的草稿不可读取`);
    }
    return {
      projectId,
      agentId: bound.agentId,
      batch: {
        batchId: batch.batchId,
        status: batch.status,
        serviceId: batch.serviceId ?? null,
        sceneIds: batch.sceneIds ?? [],
        frozenAt: batch.frozenAt,
        payloadHash: batch.payloadHash,
        items: structuredClone(batch.frozenItems ?? []),
      },
    };
  }

  const activeStatuses = new Set([BATCH_STATUS.NOTIFIED, BATCH_STATUS.ACKED, BATCH_STATUS.UNCONFIRMED]);
  const matching = (doc.batches ?? [])
    .filter(batch => batch.agentId === bound.agentId && activeStatuses.has(batch.status))
    .map(batch => ({
      batchId: batch.batchId,
      status: batch.status,
      serviceId: batch.serviceId ?? null,
      sceneIds: batch.sceneIds ?? [],
      frozenAt: batch.frozenAt,
      payloadHash: batch.payloadHash,
      items: structuredClone(batch.frozenItems ?? []),
    }));

  return {
    projectId,
    agentId: bound.agentId,
    batches: matching,
  };
}

/**
 * MCP 工具：miyoo_ack_changes
 * 仅在绑定 Agent 显式接单时推进批次与冻结项至 acked，不以宿主入队代替接单。
 */
export async function agentAckChanges({
  projectDir,
  profileDir,
  agentId,
  projectId: reqProjectId,
  batchId,
  note = '',
  now = new Date().toISOString(),
} = {}) {
  if (typeof batchId !== 'string' || !batchId.trim()) {
    reject(422, 'PATCH_INVALID', 'miyoo_ack_changes 必须提供 batchId');
  }
  const { projectReal, projectId, changesFile } = await assertSafeProjectDir(projectDir);
  const profile = await readSafeProfile({ projectReal, profileDir, projectId });
  const bound = assertAuthorizedBoundAgent({ profile, projectId, requestedProjectId: reqProjectId, agentId });

  let ackedCount = 0;
  let idempotent = false;
  const saved = await retryAtomicChanges({
    changesFile,
    projectId,
    mutator: current => {
      const batchIndex = (current.batches ?? []).findIndex(entry => entry.batchId === batchId);
      if (batchIndex < 0) reject(404, 'BATCH_NOT_FOUND', `找不到冻结批次 ${batchId}`);
      const batch = current.batches[batchIndex];
      if (batch.agentId !== bound.agentId) {
        reject(403, 'AGENT_MISMATCH', `批次 ${batchId} 归属其他 Agent，拒绝接单`);
      }
      if (![BATCH_STATUS.NOTIFIED, BATCH_STATUS.UNCONFIRMED, BATCH_STATUS.ACKED, BATCH_STATUS.DONE].includes(batch.status)) {
        reject(409, 'BATCH_NOT_DISPATCHED', `批次 ${batchId} 当前状态 (${batch.status}) 不允许接单`);
      }
      if (batch.status === BATCH_STATUS.DONE) {
        idempotent = true;
        return current;
      }

      const frozenIds = new Set((batch.frozenItems ?? []).map(fi => fi.id));
      const nextItems = (current.items ?? []).map(item => {
        if (item.activeBatchId !== batchId && !frozenIds.has(item.id)) return item;
        if (item.activeBatchId !== batchId) return item;
        if ([CHANGE_STATUS.DONE, CHANGE_STATUS.VERIFIED].includes(item.status)) return item;
        ackedCount += 1;
        return {
          ...item,
          status: CHANGE_STATUS.ACKED,
          handledBy: bound.agentId,
          updatedAt: now,
        };
      });

      const nextBatches = [...current.batches];
      nextBatches[batchIndex] = {
        ...batch,
        status: BATCH_STATUS.ACKED,
        deliveryState: 'acked',
        hasHostReceipt: true,
        ackedAt: batch.ackedAt ?? now,
        updatedAt: now,
        ...(note ? { ackNote: String(note).slice(0, 500) } : {}),
      };
      return { ...current, items: nextItems, batches: nextBatches };
    },
  });

  if (ackedCount > 0) {
    await saveDeliveryReceipt({
      projectDir: projectReal,
      profileDir,
      projectId,
      receipt: {
        batchId,
        caller: 'miyoo-mcp',
        host: bound.host,
        sessionId: bound.sessionId,
        agentId: bound.agentId,
        payloadHash: saved.data.batches.find(b => b.batchId === batchId)?.payloadHash,
        requestId: (await readDeliveryReceipt({ projectDir: projectReal, profileDir, batchId }))?.requestId ?? null,
        state: 'acked',
        updatedAt: now,
      },
    }).catch(() => {});
  }

  return {
    ok: true,
    idempotent,
    projectId,
    batchId,
    agentId: bound.agentId,
    ackedCount,
    status: 'acked',
  };
}

/**
 * MCP 工具：miyoo_report_changes
 * 逐项上报完成修改：最高仅可推进到 done（待验证），绝不可越权标为 verified；
 * 严格校对项目、绑定 Agent、已接单批次号及逐项修订号，过期/旧版回执绝不覆盖新补评或新编辑。
 */
export async function agentReportChanges({
  projectDir,
  profileDir,
  agentId,
  projectId: reqProjectId,
  batchId,
  results = [],
  now = new Date().toISOString(),
} = {}) {
  if (typeof batchId !== 'string' || !batchId.trim()) {
    reject(422, 'PATCH_INVALID', 'miyoo_report_changes 必须提供 batchId');
  }
  if (!Array.isArray(results) || !results.length) {
    reject(422, 'PATCH_INVALID', 'miyoo_report_changes 必须提供非空 results 数组');
  }
  const { projectReal, projectId, changesFile, annotationsFile, canvasFile } = await assertSafeProjectDir(projectDir);
  const profile = await readSafeProfile({ projectReal, profileDir, projectId });
  const bound = assertAuthorizedBoundAgent({ profile, projectId, requestedProjectId: reqProjectId, agentId });

  const applied = [];
  const ignored = [];

  await retryAtomicChanges({
    changesFile,
    projectId,
    mutator: async current => {
      const [annotationsRes, canvasRes] = await Promise.all([
        readOptionalDoc(annotationsFile),
        readOptionalDoc(canvasFile),
      ]);
      const synced = syncDocumentWithAnnotations(current, {
        projectId,
        canvas: canvasRes?.data ?? null,
        annotations: annotationsRes?.data ?? null,
        now,
      });

      const batchIndex = (synced.batches ?? []).findIndex(entry => entry.batchId === batchId);
      if (batchIndex < 0) reject(404, 'BATCH_NOT_FOUND', `找不到冻结批次 ${batchId}`);
      const batch = synced.batches[batchIndex];
      if (batch.agentId !== bound.agentId) {
        reject(403, 'AGENT_MISMATCH', `批次 ${batchId} 归属其他 Agent，拒绝提交修改回执`);
      }
      if (![BATCH_STATUS.ACKED, BATCH_STATUS.DONE].includes(batch.status)) {
        reject(409, 'BATCH_NOT_ACKED', `批次 ${batchId} 尚未经过 miyoo_ack_changes 确认接单（当前状态：${batch.status}）`);
      }

      const frozenById = new Map((batch.frozenItems ?? []).map(fi => [fi.id, fi]));
      const reportById = new Map();
      for (const entry of results) {
        if (!isObject(entry) || typeof entry.id !== 'string' || !Number.isInteger(entry.revision) || entry.revision < 1) {
          reject(422, 'PATCH_INVALID', 'results 每项必须包含有效的 id 与整数 revision');
        }
        if (Object.hasOwn(entry, 'status') && entry.status === CHANGE_STATUS.VERIFIED) {
          reject(403, 'VERIFY_USER_ONLY', 'Agent 回执不得直接将条目标记为 verified（人工验证专属）');
        }
        reportById.set(entry.id, entry);
      }

      const nextItems = synced.items.map(item => {
        const entry = reportById.get(item.id);
        if (!entry) return item;

        const frozen = frozenById.get(item.id);
        if (!frozen) {
          ignored.push({ id: item.id, reason: 'not_in_batch' });
          return item;
        }
        if (item.status === CHANGE_STATUS.VERIFIED) {
          ignored.push({ id: item.id, reason: 'already_verified' });
          return item;
        }
        const currentRev = item.revision ?? 1;
        if (entry.revision !== frozen.revision) {
          ignored.push({
            id: item.id,
            reason: 'stale_batch_revision',
            frozenRevision: frozen.revision,
            reportedRevision: entry.revision,
          });
          return item;
        }
        if (entry.revision < currentRev || (item.activeBatchId && item.activeBatchId !== batchId && entry.revision < currentRev)) {
          ignored.push({
            id: item.id,
            reason: 'stale_revision',
            currentRevision: currentRev,
            reportedRevision: entry.revision,
          });
          return item;
        }

        applied.push(item.id);
        return {
          ...item,
          // 明确只到 done（待验证），绝不写为 verified。
          status: CHANGE_STATUS.DONE,
          deliveredRevision: Math.max(item.deliveredRevision ?? 0, entry.revision),
          deliveredReplyCount: item.kind === 'comment' ? (frozen.replyCount ?? item.syncedReplyCount ?? 0) : 0,
          hasUnverifiedFollowUp: false,
          activeBatchId: null,
          pendingDeliveredRevision: null,
          handledBy: bound.agentId,
          agentSummary: typeof entry.summary === 'string' ? entry.summary : (item.agentSummary ?? ''),
          updatedAt: now,
        };
      });

      for (const [id] of reportById) {
        if (!synced.items.some(item => item.id === id)) {
          ignored.push({ id, reason: 'item_not_found' });
        }
      }

      const itemById = new Map(nextItems.map(item => [item.id, item]));
      const allBatchItemsHandled = (batch.frozenItems ?? []).every(fi => {
        const live = itemById.get(fi.id);
        return !live
          || live.status === CHANGE_STATUS.VERIFIED
          || (live.status === CHANGE_STATUS.DONE && (live.deliveredRevision ?? 0) >= fi.revision)
          || (live.revision ?? 1) > fi.revision;
      });

      const nextBatches = [...synced.batches];
      nextBatches[batchIndex] = {
        ...batch,
        status: allBatchItemsHandled ? BATCH_STATUS.DONE : BATCH_STATUS.ACKED,
        deliveryState: allBatchItemsHandled ? 'done' : 'acked',
        reportedAt: now,
        updatedAt: now,
      };

      return { ...synced, items: nextItems, batches: nextBatches };
    },
  });

  return {
    ok: applied.length > 0,
    projectId,
    batchId,
    agentId: bound.agentId,
    applied,
    ignored,
    nextStatus: applied.length > 0 ? CHANGE_STATUS.DONE : null,
  };
}

export async function readChangesJsonBody(request, maxBytes = MiB) {
  const contentType = request.headers['content-type'] ?? '';
  if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(contentType)) {
    reject(415, 'CONTENT_TYPE_UNSUPPORTED', '请求体必须是 application/json');
  }
  if (Number(request.headers['content-length']) > maxBytes) {
    reject(413, 'BODY_TOO_LARGE', '请求体过大');
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > maxBytes) reject(413, 'BODY_TOO_LARGE', '请求体过大');
    chunks.push(chunk);
  }
  try {
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    return JSON.parse(raw);
  } catch {
    reject(422, 'PATCH_INVALID', '请求体不是有效的 UTF-8 JSON');
  }
}

export function parseChangesIfMatch(headerValue) {
  const match = /^(?:"([a-f0-9]{64}|missing)")$/.exec(headerValue ?? '');
  if (!match) reject(428, 'ETAG_REQUIRED', 'If-Match 必须携带文件 ETag');
  return match[1] === 'missing' ? null : match[1];
}

export async function handleChangesRequest(request, {
  pathname,
  origin,
  projectDir,
  profileDir,
  hostAdapter,
  onMutated,
}) {
  try {
    if (pathname === '/api/changes' && request.method === 'GET') {
      const fetchSite = request.headers['sec-fetch-site'];
      if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
        reject(403, 'CROSS_SITE_FORBIDDEN', '禁止跨站读取修改单');
      }
      const data = await loadChangeSheet({ projectDir, profileDir });
      return { status: 200, body: data };
    }

    if (pathname === '/api/changes' && request.method === 'PATCH') {
      if (request.headers.origin !== origin) reject(403, 'ORIGIN_FORBIDDEN', 'Origin 不匹配');
      const expectedEtag = parseChangesIfMatch(request.headers['if-match']);
      const body = await readChangesJsonBody(request);
      const result = await mutateChangeSheetDrafts({ projectDir, profileDir, expectedEtag, body });
      onMutated?.();
      return { status: 200, body: result };
    }

    if (pathname === '/api/changes/notify' && request.method === 'POST') {
      if (request.headers.origin !== origin) reject(403, 'ORIGIN_FORBIDDEN', 'Origin 不匹配');
      const body = await readChangesJsonBody(request);
      const result = await notifyChanges({ projectDir, profileDir, body, hostAdapter });
      onMutated?.();
      return { status: result.statusCode, body: result };
    }

    if (pathname === '/api/changes/retry' && request.method === 'POST') {
      if (request.headers.origin !== origin) reject(403, 'ORIGIN_FORBIDDEN', 'Origin 不匹配');
      const body = await readChangesJsonBody(request);
      const result = await retryBatchDelivery({ projectDir, profileDir, body, hostAdapter });
      onMutated?.();
      return { status: result.statusCode, body: result };
    }

    if (pathname === '/api/changes/verify' && request.method === 'POST') {
      if (request.headers.origin !== origin) reject(403, 'ORIGIN_FORBIDDEN', 'Origin 不匹配');
      const expectedEtag = parseChangesIfMatch(request.headers['if-match']);
      const body = await readChangesJsonBody(request);
      const result = await verifyChangeItems({ projectDir, profileDir, expectedEtag, body });
      onMutated?.();
      return { status: 200, body: result };
    }

    if (pathname === '/api/changes') {
      return { status: 405, headers: { Allow: 'GET, PATCH' }, body: { message: '请求方法不受支持' } };
    }
    if (['/api/changes/notify', '/api/changes/retry', '/api/changes/verify'].includes(pathname)) {
      return { status: 405, headers: { Allow: 'POST' }, body: { message: '请求方法不受支持' } };
    }
    return { status: 404, body: { message: '修改单路径不存在' } };
  } catch (error) {
    if (error instanceof ChangesError) {
      return {
        status: error.status,
        ...(error.status === 413 && { headers: { Connection: 'close' } }),
        body: {
          code: error.code,
          message: error.message,
          ...(error.reason !== undefined && { reason: error.reason }),
          ...(error.deliveryState !== undefined && { deliveryState: error.deliveryState }),
          ...(error.batchId !== undefined && { batchId: error.batchId }),
          ...(error.diagnostics !== undefined && { diagnostics: error.diagnostics }),
        },
      };
    }
    if (error instanceof StoreError && error.code === 'ETAG_CONFLICT') {
      const latest = await loadChangeSheet({ projectDir, profileDir }).catch(() => null);
      return {
        status: 409,
        body: {
          code: 'ETAG_CONFLICT',
          message: error.message,
          etag: latest?.etag ?? error.currentEtag ?? null,
          ...(latest && { data: latest.data, summary: latest.summary }),
        },
      };
    }
    if (error instanceof StoreError && error.code !== 'LOCK_TIMEOUT') {
      return { status: 422, body: { code: error.code, message: error.message } };
    }
    throw error;
  }
}
