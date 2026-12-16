import { createHash, randomUUID } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { patch, read, SCHEMA_VERSION, StoreError, validateDocument, write } from '@miyoo/schema';
import { projectIdFor, within } from './project-location.mjs';
import { expectedOrcaAgentId } from './agents.mjs';
import { applyBatchPresence, PRESENCE_MAX_TTL_MS } from './presence.mjs';
import {
  canReplayHostDelivery,
  collectBoundAgents,
  createOrcaHostAdapter,
  formatWakeupBatchMessage,
  hashDeliveryPayload,
  hashDeliveryText,
  markDeliveryBatchesRead,
  readAllDeliveryReceipts,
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

export const UNIFIED_CHANGE_STATE = Object.freeze({
  PENDING: 'pending',
  QUEUED: 'queued',
  PROCESSING: 'processing',
  AWAITING_VERIFY: 'awaiting_verify',
  VERIFIED: 'verified',
});

const UNIFIED_STATE_LABELS = Object.freeze({
  [UNIFIED_CHANGE_STATE.PENDING]: '待发送',
  [UNIFIED_CHANGE_STATE.QUEUED]: '排队中',
  [UNIFIED_CHANGE_STATE.PROCESSING]: '处理中',
  [UNIFIED_CHANGE_STATE.AWAITING_VERIFY]: '待验证',
  [UNIFIED_CHANGE_STATE.VERIFIED]: '已验证',
});

export const BATCH_STATUS = Object.freeze({
  PREPARING: 'preparing',
  SENDING: 'sending',
  NOTIFIED: 'notified',
  ACKED: 'acked',
  DONE: 'done',
  DELIVERY_FAILED: 'delivery_failed',
  UNCONFIRMED: 'unconfirmed',
  SUPERSEDED: 'superseded',
});

const MiB = 1024 ** 2;
const DEFAULT_INFLIGHT_LEASE_MS = 30000;
const DEFAULT_MERGE_MAX_AGE_MS = 10 * 60 * 1000;
const activeInFlightDeliveries = new Set();
const readBatchTimestamps = new Map();
const readBatchKey = (projectId, batchId) => `${projectId}:${batchId}`;
const sceneIdPattern = /^[a-z][a-z0-9_-]{1,63}$/;
const projectIdPattern = /^(?!xn-)[a-z0-9]+(?:-[a-z0-9]+)*$/;
const forbiddenCanvasKeys = new Set([
  'command', 'cmd', 'shell', 'exec', 'url', 'webhook', 'webhookUrl',
  'credentials', 'token', 'password', 'secret', 'sessionId', 'orcaSessionId',
  'agentEndpoint', 'retryRequestId', 'requestId', 'now', 'environment', 'host', 'caller',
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

export function commentItemKey(annotationId) {
  return `comment:${annotationId}`;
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

// 来源的 resolved 是独立于人工验收的暂停状态。修改单的「转为待改」不会改写
// 旧标注文件，因此只对本次 resolved 保留显式重开标记，看到新的来源状态即撤销。
function syncCommentResolutions(doc, annotations, now, event = null) {
  const notes = new Map((annotations?.items ?? []).filter(Boolean).map(note => [note.id, note]));
  let changed = false;
  const items = (doc.items ?? []).map(item => {
    if (item.kind !== 'comment' || item.removedFromSource) return item;
    if (item.status === CHANGE_STATUS.VERIFIED) return item;
    const note = notes.get(item.annotationId);
    if (!note) return item;
    const reopened = item['x-miyoo-reopened'] === true;
    const explicit = event?.id === note.id && event.status === note.status;
    // 外部处理后立刻从标注入口重开，中间可能还没有任何一次修改单读取。
    const wasResolved = explicit && event.previousStatus === 'resolved' && !reopened;
    if (!item.legacyResolved && note['x-verified'] !== true && (wasResolved || (note.status === 'resolved' && (!reopened || explicit)))) {
      changed = true;
      return {
        ...item,
        legacyStatus: note.status,
        legacyResolved: true,
        'x-miyoo-reopened': false,
        // 旧回报只能结算原批次，不能再修改当前条目。
        revision: (item.revision ?? 1) + 1,
        hasUnverifiedFollowUp: false,
        updatedAt: now,
      };
    }
    if (reopened && note.status !== 'resolved') {
      changed = true;
      return { ...item, 'x-miyoo-reopened': false };
    }
    return item;
  });
  return changed ? { ...doc, items } : doc;
}

function syncDocumentWithAnnotations(doc, { projectId, canvas, annotations, now }) {
  doc = syncCommentResolutions(doc, annotations, now);
  const sceneMap = buildSceneMap(canvas);
  const canvasLoaded = Boolean(canvas && Array.isArray(canvas.scenes));
  const annotationsLoaded = Boolean(annotations && Array.isArray(annotations.items));
  const existingItems = Array.isArray(doc.items) ? doc.items : [];
  const nextNonComments = [];
  const commentByAnnotationId = new Map();

  for (const item of existingItems) {
    if (!item || typeof item !== 'object') continue;
    if (item.kind === 'comment' && item.annotationId) {
      commentByAnnotationId.set(item.annotationId, item);
    } else {
      const anchorState = canvasLoaded
        ? (sceneMap.has(item.sceneId) ? 'located' : 'scene_missing')
        : (item.anchorState ?? 'located');
      nextNonComments.push({
        ...item,
        anchorState,
      });
    }
  }

  const nextComments = [];
  const seenAnnotationIds = new Set();

  for (const note of annotations?.items ?? []) {
    if (!note?.id) continue;
    seenAnnotationIds.add(note.id);
    const existing = commentByAnnotationId.get(note.id);

    if (note.status === 'deleted' || note.status === 'removed') {
      if (existing) {
        nextComments.push({
          ...existing,
          anchorState: 'removed',
          removedFromSource: true,
          legacyStatus: note.status,
          textSnapshot: note.text ?? existing.textSnapshot ?? '',
        });
      }
      continue;
    }

    if (note.status === 'orphaned') {
      if (existing) {
        const board = sceneMap.get(note.scene);
        const replies = Array.isArray(note['x-replies']) ? note['x-replies'] : [];
        nextComments.push({
          ...existing,
          sceneTitle: board?.title ?? note.sceneTitle ?? existing.sceneTitle ?? note.scene,
          route: note.route ?? board?.source?.path ?? existing.route ?? '/',
          point: note.point ?? existing.point ?? null,
          anchor: note['x-anchor'] ?? existing.anchor ?? null,
          anchorState: 'orphaned',
          removedFromSource: Boolean(existing.removedFromSource),
          legacyStatus: 'orphaned',
          textSnapshot: note.text ?? existing.textSnapshot ?? '',
          syncedReplyCount: replies.length,
        });
      }
      continue;
    }

    const id = commentItemKey(note.id);
    const board = sceneMap.get(note.scene);
    const serviceId = board?.source?.service ?? existing?.serviceId ?? null;
    const replies = Array.isArray(note['x-replies']) ? note['x-replies'] : [];
    const currentHash = annotationDigest(note);

    if (!existing) {
      const isVerifiedNote = note['x-verified'] === true;
      const isLegacyResolved = !isVerifiedNote && note.status === 'resolved';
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
        selector: note['x-anchor']?.selector || note['x-anchor']?.target?.css || '',
        elementText: note['x-anchor']?.text || note['x-anchor']?.target?.text || '页面标注',
        elementKey: note['x-anchor']?.selector || note['x-anchor']?.target?.css || note['x-anchor']?.text || note['x-anchor']?.target?.text || `point:${note.id}`,
        point: note.point ?? null,
        anchor: note['x-anchor'] ?? null,
        anchorState: 'located',
        removedFromSource: false,
        textSnapshot: note.text ?? '',
        legacyStatus: note.status ?? 'open',
        legacyResolved: isLegacyResolved,
        sourceHash: currentHash,
        syncedReplyCount: replies.length,
        status: isVerifiedNote ? CHANGE_STATUS.VERIFIED : CHANGE_STATUS.PENDING,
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

    if (existing.removedFromSource) {
      // 已明确删除的历史条目不得静默复活。
      nextComments.push(existing);
      continue;
    }

    const contentChanged = existing.sourceHash !== currentHash || (existing.syncedReplyCount ?? 0) !== replies.length;
    const hadDelivery = (existing.deliveredRevision ?? 0) > 0 || Boolean(existing.activeBatchId);
    const nextRevision = contentChanged ? (existing.revision ?? 1) + 1 : (existing.revision ?? 1);
    const nextFollowUp = contentChanged && hadDelivery && !existing.legacyResolved
      ? true
      : Boolean(existing.hasUnverifiedFollowUp);
    let nextStatus = existing.status;
    if (contentChanged && !existing.legacyResolved && (nextStatus === CHANGE_STATUS.VERIFIED || nextStatus === CHANGE_STATUS.DONE)) {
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
      selector: note['x-anchor']?.selector || note['x-anchor']?.target?.css || existing.selector || '',
      elementText: note['x-anchor']?.text || note['x-anchor']?.target?.text || existing.elementText || '页面标注',
      point: note.point ?? existing.point ?? null,
      anchor: note['x-anchor'] ?? existing.anchor ?? null,
      anchorState: 'located',
      removedFromSource: false,
      textSnapshot: note.text ?? existing.textSnapshot ?? '',
      legacyStatus: note.status ?? 'open',
      legacyResolved: Boolean(existing.legacyResolved),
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

  for (const [annotationId, existing] of commentByAnnotationId.entries()) {
    if (seenAnnotationIds.has(annotationId)) continue;
    if (existing.removedFromSource) {
      nextComments.push({
        ...existing,
        anchorState: 'removed',
        removedFromSource: true,
      });
      continue;
    }
    // 仅从源文件中缺席（无明确删除事件或删除标记）时只标 missing，完整保留原记录、核验与批次历史。
    nextComments.push({
      ...existing,
      anchorState: annotationsLoaded ? 'missing' : (existing.anchorState === 'orphaned' ? 'orphaned' : 'missing'),
      removedFromSource: false,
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

const AGENT_BRAND_PATTERNS = [
  { brand: 'claude', pattern: /claude|anthropic/i },
  { brand: 'antigravity', pattern: /antigravity|\bagy\b/i },
  { brand: 'codex', pattern: /codex|openai/i },
  { brand: 'cursor', pattern: /cursor/i },
  { brand: 'copilot', pattern: /copilot/i },
];

function inferAgentBrand(agent) {
  const candidates = [agent?.clientInfo?.name, agent?.agentType, agent?.name]
    .filter(v => typeof v === 'string' && v.trim());
  for (const text of candidates) {
    const matched = AGENT_BRAND_PATTERNS.find(entry => entry.pattern.test(text));
    if (matched) return matched.brand;
  }
  return null;
}

export function resolveUnifiedChangeItemState(item, { batchesById = null, lastBatchByItemId = null, agentsById = null } = {}) {
  if (!item || typeof item !== 'object') return null;
  const activeBatch = item.activeBatchId && batchesById ? (batchesById.get(item.activeBatchId) ?? null) : null;
  const lastBatch = activeBatch ?? (lastBatchByItemId ? (lastBatchByItemId.get(item.id) ?? null) : null);

  let unifiedState = UNIFIED_CHANGE_STATE.PENDING;
  if (item.status === CHANGE_STATUS.VERIFIED) {
    unifiedState = UNIFIED_CHANGE_STATE.VERIFIED;
  } else if (item.status === CHANGE_STATUS.DONE) {
    const upToDate = !item.hasUnverifiedFollowUp && (item.revision ?? 1) <= (item.deliveredRevision ?? 0);
    if (upToDate) {
      unifiedState = UNIFIED_CHANGE_STATE.AWAITING_VERIFY;
    } else if (activeBatch?.status === BATCH_STATUS.ACKED) {
      unifiedState = UNIFIED_CHANGE_STATE.PROCESSING;
    } else if (item.activeBatchId) {
      unifiedState = UNIFIED_CHANGE_STATE.QUEUED;
    } else {
      unifiedState = UNIFIED_CHANGE_STATE.PENDING;
    }
  } else if (item.status === CHANGE_STATUS.ACKED) {
    unifiedState = activeBatch?.status === BATCH_STATUS.DONE
      ? UNIFIED_CHANGE_STATE.AWAITING_VERIFY
      : UNIFIED_CHANGE_STATE.PROCESSING;
  } else if (item.status === CHANGE_STATUS.NOTIFIED) {
    if (activeBatch?.status === BATCH_STATUS.ACKED) {
      unifiedState = UNIFIED_CHANGE_STATE.PROCESSING;
    } else if (activeBatch?.status === BATCH_STATUS.DONE) {
      unifiedState = UNIFIED_CHANGE_STATE.AWAITING_VERIFY;
    } else {
      unifiedState = UNIFIED_CHANGE_STATE.QUEUED;
    }
  } else if (item.activeBatchId) {
    unifiedState = activeBatch?.status === BATCH_STATUS.ACKED
      ? UNIFIED_CHANGE_STATE.PROCESSING
      : UNIFIED_CHANGE_STATE.QUEUED;
  }

  const resolvedAgentId = activeBatch?.agentId || item.handledBy || lastBatch?.agentId || null;
  const connected = resolvedAgentId && agentsById ? (agentsById.get(resolvedAgentId) ?? null) : null;
  const resolvedAgentLabel = connected?.name || activeBatch?.agentLabel || lastBatch?.agentLabel || resolvedAgentId;
  const brand = connected ? inferAgentBrand(connected) : (resolvedAgentLabel ? inferAgentBrand({ name: resolvedAgentLabel }) : null);
  const boardId = item.boardId ?? item.sceneId ?? null;

  return {
    unifiedState,
    unifiedLabel: UNIFIED_STATE_LABELS[unifiedState] ?? '待发送',
    boardId,
    anchorInfo: {
      boardId,
      sceneId: item.sceneId ?? null,
      route: item.route ?? '/',
      selector: item.selector || null,
      elementText: item.elementText || null,
      elementKey: item.elementKey || null,
      point: item.point ?? null,
      anchor: item.anchor ?? null,
      anchorState: item.anchorState ?? 'located',
    },
    batch: activeBatch
      ? {
          batchId: activeBatch.batchId,
          status: activeBatch.status,
          frozenAt: activeBatch.frozenAt ?? null,
          ackedAt: activeBatch.ackedAt ?? null,
          reportedAt: activeBatch.reportedAt ?? null,
          recallable: item.status === CHANGE_STATUS.NOTIFIED && activeBatch.status === BATCH_STATUS.NOTIFIED,
        }
      : (lastBatch
          ? {
              batchId: lastBatch.batchId,
              status: lastBatch.status,
              frozenAt: lastBatch.frozenAt ?? null,
              ackedAt: lastBatch.ackedAt ?? null,
              reportedAt: lastBatch.reportedAt ?? null,
              recallable: false,
            }
          : null),
    agent: resolvedAgentId
      ? {
          agentId: resolvedAgentId,
          agentLabel: resolvedAgentLabel,
          agentType: connected?.agentType ?? null,
          brand,
          color: connected?.color ?? null,
        }
      : null,
  };
}

function hydrateItemsForView(doc, annotations, { connectedAgents = [] } = {}) {
  const noteById = new Map((annotations?.items ?? []).map(note => [note.id, note]));
  const batches = Array.isArray(doc?.batches) ? doc.batches : [];
  const batchesById = new Map(batches.map(b => [b.batchId, b]));
  const lastBatchByItemId = new Map();
  for (const batch of batches) {
    if (!batch || batch.status === BATCH_STATUS.DELIVERY_FAILED || batch.status === BATCH_STATUS.SUPERSEDED) continue;
    for (const fi of batch.frozenItems ?? []) {
      if (fi?.id) lastBatchByItemId.set(fi.id, batch);
    }
  }
  const agentsById = new Map((connectedAgents ?? []).filter(a => a?.agentId).map(a => [a.agentId, a]));

  return (doc.items ?? []).map(item => {
    const note = item.kind === 'comment' ? noteById.get(item.annotationId) : null;
    const base = item.kind !== 'comment'
      ? { ...item }
      : (!note
          ? {
              ...item,
              text: item.textSnapshot ?? '',
              author: null,
              attachments: [],
              replies: [],
            }
          : {
              ...item,
              text: note.text,
              author: note.author ?? '未署名',
              authorAvatar: note['x-author-avatar'] ?? null,
              attachments: Array.isArray(note['x-attachments']) ? note['x-attachments'] : [],
              replies: Array.isArray(note['x-replies']) ? note['x-replies'] : [],
              legacyStatus: note.status ?? item.legacyStatus ?? 'open',
            });
    const unified = resolveUnifiedChangeItemState(base, { batchesById, lastBatchByItemId, agentsById });
    return {
      ...base,
      ...unified,
    };
  });
}

function selectDeliverableItems(items = []) {
  const openItems = items.filter(item => (
    item
    && !item.legacyResolved
    && !item.removedFromSource
    && item.anchorState !== 'orphaned'
    && item.anchorState !== 'missing'
    && item.status !== CHANGE_STATUS.VERIFIED
  ));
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

function pickEffectiveLatestBatch(batches = []) {
  for (let idx = batches.length - 1; idx >= 0; idx -= 1) {
    const batch = batches[idx];
    if (!batch) continue;
    if (batch.status === BATCH_STATUS.SUPERSEDED && batch.errorReason === 'recalled_by_user') {
      continue;
    }
    return batch;
  }
  return null;
}

function summarizeView(items = [], batches = []) {
  const isOrphanedPending = item => item.anchorState === 'orphaned' && item.status === CHANGE_STATUS.PENDING;
  const active = items.filter(item => !item.legacyResolved && !item.removedFromSource && !isOrphanedPending(item));
  const legacy = items.filter(item => item.legacyResolved && !item.removedFromSource && item.status !== CHANGE_STATUS.VERIFIED);
  const open = active.filter(item => item.status !== CHANGE_STATUS.VERIFIED);
  const verifiedCount = items.filter(item => item.status === CHANGE_STATUS.VERIFIED).length;
  const orphanedCount = items.filter(item => item.anchorState === 'orphaned' && !item.removedFromSource).length;
  const missingCount = items.filter(item => item.anchorState === 'missing' && !item.removedFromSource).length;
  const removedCount = items.filter(item => item.removedFromSource === true).length;
  const counts = {
    total: active.length,
    remaining: open.length,
    pending: 0,
    notified: 0,
    acked: 0,
    done: 0,
    verified: verifiedCount,
    legacy: legacy.length,
    orphaned: orphanedCount,
    missing: missingCount,
    removed: removedCount,
  };
  const unifiedCounts = {
    pending: 0,
    queued: 0,
    processing: 0,
    awaiting_verify: 0,
    verified: verifiedCount,
  };
  for (const item of open) {
    if (item.status === CHANGE_STATUS.PENDING) counts.pending += 1;
    else if (item.status === CHANGE_STATUS.NOTIFIED) counts.notified += 1;
    else if (item.status === CHANGE_STATUS.ACKED) counts.acked += 1;
    else if (item.status === CHANGE_STATUS.DONE) counts.done += 1;

    if (item.unifiedState === UNIFIED_CHANGE_STATE.QUEUED) unifiedCounts.queued += 1;
    else if (item.unifiedState === UNIFIED_CHANGE_STATE.PROCESSING) unifiedCounts.processing += 1;
    else if (item.unifiedState === UNIFIED_CHANGE_STATE.AWAITING_VERIFY) unifiedCounts.awaiting_verify += 1;
    else unifiedCounts.pending += 1;
  }
  const deliverable = selectDeliverableItems(items);
  const latestBatch = pickEffectiveLatestBatch(batches);
  return {
    ...counts,
    unifiedCounts,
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

function assertHostAdapterSupported(routing, hostAdapter) {
  if (!hostAdapter || typeof hostAdapter.send !== 'function') {
    reject(422, 'CHANNEL_UNAVAILABLE', '当前环境未挂载可用的本地宿主唤醒适配器', {
      reason: 'channel_unavailable',
      deliveryState: 'failed_not_sent',
    });
  }
  const host = routing?.host;
  if (!['orca', 'custom-adapter'].includes(host) || (hostAdapter.name && hostAdapter.name !== host)) {
    reject(422, 'CHANNEL_UNAVAILABLE', `不支持或未挂载目标宿主通道：${host || 'unknown'}`, {
      reason: 'channel_unavailable',
      deliveryState: 'failed_not_sent',
    });
  }
}

export async function markAnnotationRemovedInChanges({
  projectDir,
  annotationId,
  noteText,
  now = new Date().toISOString(),
} = {}) {
  if (typeof annotationId !== 'string' || !annotationId.trim()) return { changed: false };
  const { projectId, changesFile } = await assertSafeProjectDir(projectDir);
  const existing = await readOptionalDoc(changesFile);
  if (!existing) return { changed: false };
  const targetId = commentItemKey(annotationId);
  if (!(existing.data.items ?? []).some(item => item?.id === targetId)) {
    return { changed: false };
  }
  let updated = false;
  const savedReport = await retryAtomicChanges({
    changesFile,
    projectId,
    mutator: current => {
      let localChanged = false;
      const items = (current.items ?? []).map(item => {
        if (item?.id !== targetId) return item;
        localChanged = true;
        return {
          ...item,
          anchorState: 'removed',
          removedFromSource: true,
          legacyStatus: 'removed',
          ...(noteText !== undefined ? { textSnapshot: noteText } : {}),
          updatedAt: now,
        };
      });
      updated = localChanged;
      return localChanged ? { ...current, items } : current;
    },
  });
  return { changed: updated };
}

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
      ...(item.scopeMode != null && { scopeMode: item.scopeMode }),
      ...(item.ruleSelector != null && { ruleSelector: item.ruleSelector }),
      ...(item.fallbackSignature != null && { fallbackSignature: item.fallbackSignature }),
      ...(item.affectedCount != null && { affectedCount: item.affectedCount }),
      ...(item.affectedScenes != null && { affectedScenes: item.affectedScenes }),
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
export function derivePersistedBoardOwners({ doc, deliveries = {} } = {}) {
  const batches = Array.isArray(doc?.batches) ? doc.batches : [];
  const bestByTarget = new Map();

  for (let index = 0; index < batches.length; index += 1) {
    const batch = batches[index];
    if (!batch || typeof batch !== 'object' || !VALID_OWNER_BATCH_STATUSES.has(batch.status)) {
      continue;
    }
    const receipt = isObject(deliveries) ? deliveries[batch.batchId] : null;
    const sessionAgentId = typeof receipt?.sessionId === 'string' && receipt.sessionId.trim()
      ? expectedOrcaAgentId(receipt.sessionId.trim())
      : null;
    const agentId = typeof batch.agentId === 'string' && batch.agentId.trim()
      ? batch.agentId.trim()
      : sessionAgentId;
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
          ...(sessionAgentId && sessionAgentId !== agentId ? { sessionAgentId } : {}),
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
      ...(entry.sessionAgentId ? { sessionAgentId: entry.sessionAgentId } : {}),
      agentLabel: entry.agentLabel,
      batchId: entry.batchId,
      status: entry.status,
      updatedAt: entry.updatedAt,
    };
  }
  return owners;
}

export async function readPersistedBoardOwners({ projectDir, profileDir } = {}) {
  const { projectReal, projectId, changesFile } = await assertSafeProjectDir(projectDir);
  const [changesRes, deliveries] = await Promise.all([
    readOptionalDoc(changesFile),
    readAllDeliveryReceipts({ projectDir: projectReal, profileDir }).catch(() => ({})),
  ]);
  if (!changesRes?.data) return {};
  if (changesRes.data.projectId && changesRes.data.projectId !== projectId) return {};
  return derivePersistedBoardOwners({ doc: changesRes.data, deliveries });
}

export async function loadChangeSheet({ projectDir, profileDir, serverInstanceId = null, connectedAgents = [] } = {}) {
  const { projectReal, projectId, changesFile, annotationsFile, canvasFile } = await assertSafeProjectDir(projectDir);
  let changesRes = await readOptionalDoc(changesFile);
  if (changesRes?.data) {
    if (changesRes.data.projectId !== projectId) {
      reject(403, 'PROJECT_MISMATCH', 'changes.json 所属项目与工作区不一致');
    }
    const checkStale = reconcileInFlightDoc(changesRes.data, { serverInstanceId });
    if (checkStale.changed) {
      changesRes = await retryAtomicChanges({
        changesFile,
        projectId,
        mutator: current => reconcileInFlightDoc(current, { serverInstanceId }).doc,
      });
    }
  }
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
  const items = hydrateItemsForView(reconciled, annotations, { connectedAgents });
  const deliverable = selectDeliverableItems(items);
  const targetItems = deliverable.length ? deliverable : items.slice(0, 1);
  const explicitBinding = resolveBatchBinding({ profile, projectId, items: targetItems, includeDefault: false });
  const binding = explicitBinding.ok
    ? explicitBinding
    : resolveBatchBinding({ profile, projectId, items: targetItems, includeDefault: true });
  const explicitConflict = !explicitBinding.ok && explicitBinding.reason !== 'unbound' && explicitBinding.reason !== 'empty';

  const boardOwners = derivePersistedBoardOwners({ doc: reconciled, deliveries });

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

function confirmedRetryResult(projectId, batch, etag) {
  return {
    ok: true,
    idempotent: true,
    statusCode: 200,
    projectId,
    batchId: batch.batchId,
    deliveryState: batch.deliveryState ?? batch.status,
    etag,
    batch,
    message: '批次已确认送达，无需重复发送',
  };
}

function applyNotifiedBatchPresence({ presenceHub, doc, batch, connectedAgents = [] }) {
  if (!presenceHub || !batch || batch.status !== BATCH_STATUS.NOTIFIED || !batch.agentId) return;
  try {
    const hasAckedBatch = (doc?.batches ?? []).some(
      b => b.agentId === batch.agentId && b.batchId !== batch.batchId && b.status === BATCH_STATUS.ACKED,
    );
    if (hasAckedBatch) return;
    const live = presenceHub.snapshot?.()?.agents?.find(a => a.agentId === batch.agentId);
    if (live && live.batchId !== batch.batchId && ['editing', 'generating', 'reviewing'].includes(live.action)) {
      return;
    }
    const liveById = new Map((doc?.items ?? []).map(item => [item.id, item]));
    const batchItems = (batch.frozenItems ?? []).map(fi => {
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
      items: batchItems,
      action: 'thinking',
      ttlMs: PRESENCE_MAX_TTL_MS,
    });
  } catch {}
}

async function executeHostDeliveryAndSettle({
  projectReal,
  profileDir,
  projectId,
  changesFile,
  annotationsFile,
  hasComments,
  batchId,
  routing,
  messageText,
  textHash,
  payloadHash,
  caller,
  retryRequestId = null,
  runPreflight = false,
  hostAdapter,
  existingReceipt = null,
  serverInstanceId = null,
  leaseMs = DEFAULT_INFLIGHT_LEASE_MS,
  replayMode = false,
  precomputedPreflight = null,
  connectedAgents = [],
  presenceHub = null,
}) {
  let hostResult = null;
  try {
    if (runPreflight && precomputedPreflight) {
      if (!precomputedPreflight.ok) {
        hostResult = {
          ...precomputedPreflight,
          definiteNotSent: precomputedPreflight.definiteNotSent !== false,
          unconfirmed: false,
        };
      }
    } else if (runPreflight && typeof hostAdapter.inspectSession === 'function') {
      let preflight;
      try {
        preflight = await hostAdapter.inspectSession({
          sessionId: routing.sessionId,
          environment: routing.environment,
        });
      } catch (err) {
        preflight = {
          ok: false,
          definiteNotSent: true,
          unconfirmed: false,
          reason: 'preflight_failed',
          message: err?.message || '宿主会话预检异常，消息尚未发出',
        };
      }
      if (preflight && !preflight.ok) {
        hostResult = {
          ...preflight,
          definiteNotSent: preflight.definiteNotSent !== false,
          unconfirmed: false,
        };
      }
    }

    const sendingNow = new Date().toISOString();
    let delivery;
    async function sendToHost() {
      let result;
      try {
        result = await hostAdapter.send({
          sessionId: routing.sessionId,
          text: messageText,
          environment: routing.environment ?? null,
          now: Boolean(routing.now),
          retryRequestId,
        });
      } catch (err) {
        result = {
          ok: false,
          definiteNotSent: false,
          unconfirmed: true,
          requestId: null,
          reason: 'send_exception',
          message: err?.message || '宿主投递调用异常中断，无法确认是否已发送',
        };
      }
      if (!result || typeof result !== 'object') {
        result = {
          ok: false,
          definiteNotSent: false,
          unconfirmed: true,
          requestId: null,
          reason: 'empty_host_result',
          message: '发送后暂未收到有效回执，无法确认是否已送达',
        };
      }
      return result;
    }

    function requireOwner(batch, phase) {
      if (!batch || batch.status !== phase || batch.ownerPid !== process.pid ||
          batch.ownerInstanceId !== serverInstanceId || !activeInFlightDeliveries.has(batchId)) {
        reject(409, 'BATCH_SUPERSEDED', '批次已失去派发权，不能继续发送或写回旧回执');
      }
    }

    const acceptedDuringReplay = batch => replayMode &&
      (batch?.status === BATCH_STATUS.ACKED || batch?.status === BATCH_STATUS.DONE);

    async function markSending(annotations) {
      const nextLease = new Date(Date.now() + leaseMs).toISOString();
      const sending = await retryAtomicChanges({
        changesFile,
        projectId,
        mutator: async current => {
          const batch = current.batches.find(entry => entry.batchId === batchId);
          // 重放等待本机账本期间，原消息可能已被接单。按锁内最新状态判定，
          // 显式重开后已废止的批次仍须经过归属校验并拒绝。
          if (acceptedDuringReplay(batch)) return current;
          requireOwner(batch, replayMode ? BATCH_STATUS.SENDING : BATCH_STATUS.PREPARING);
          const owned = new Map(current.items.filter(item => item.activeBatchId === batchId)
            .map(item => [item.id, item.pendingDeliveredRevision]));
          if (batch.frozenItems.some(item => owned.get(item.id) !== item.revision)) {
            reject(409, 'BATCH_SUPERSEDED', '冻结条目已不属于当前批次，禁止重复派发');
          }
          if (!replayMode) {
            // 预检期间来源还可能改变。尚未发送的整批一旦含已处理项就停止，
            // 绝不删改其中一项后沿用原批次标识或哈希。
            const source = annotations ?? (await readOptionalDoc(annotationsFile))?.data;
            current = syncCommentResolutions(current, source, sendingNow);
            const resolvedIds = new Set(current.items.filter(item => item.legacyResolved).map(item => item.id));
            if (batch.frozenItems.some(item => resolvedIds.has(item.id))) return current;
          }
          return {
            ...current,
            batches: (current.batches ?? []).map(b => {
              if (b.batchId !== batchId) return b;
              return {
                ...b,
                status: BATCH_STATUS.SENDING,
                deliveryState: 'sending',
                sendingAt: b.sendingAt ?? sendingNow,
                leaseExpiresAt: nextLease,
                updatedAt: sendingNow,
              };
            }),
          };
        },
      });
      const committed = sending.data.batches.find(entry => entry.batchId === batchId);
      if (acceptedDuringReplay(committed)) return confirmedRetryResult(projectId, committed, sending.etag);
      if (committed?.status === BATCH_STATUS.PREPARING) {
        hostResult = {
          ok: false, definiteNotSent: true, reason: 'batch_superseded',
          message: '发送前有评论已处理，本批次未发出，请重新发起通知',
        };
        return;
      }
      requireOwner(committed, BATCH_STATUS.SENDING);
    }

    // 在账本等待之后提交发送权，提交成功至调用宿主之间不再等待其它 I/O。
    const guardComments = hasComments && !replayMode;
    if (!hostResult) {
      await saveDeliveryReceipt({
        projectDir: projectReal,
        profileDir,
        projectId,
        receipt: {
          ...(existingReceipt ?? {}),
          batchId,
          caller,
          host: routing.host,
          sessionId: routing.sessionId,
          agentId: routing.agentId,
          environment: routing.environment ?? null,
          now: Boolean(routing.now),
          payloadHash,
          textHash,
          messageText,
          requestId: existingReceipt?.requestId ?? null,
          state: 'sending',
          createdAt: existingReceipt?.createdAt ?? sendingNow,
          updatedAt: sendingNow,
        },
      }).catch(() => {});

      if (guardComments) {
        try {
          await withLockedAnnotations(annotationsFile, async annotations => {
            await markSending(annotations);
            // 在锁内同步调用 send，不能在锁内等待宿主回执。
            if (!hostResult) delivery = sendToHost();
          });
        } catch (error) {
          if (error instanceof ChangesError) throw error;
          // 调用开始后的锁清理或外部文件冲突不能把已发批次当成未发重试。
          if (!delivery) {
            hostResult = {
              ok: false, definiteNotSent: true, reason: 'annotation_check_failed',
              message: '发送前无法确认评论状态，本批次未发出，请重新检查修改单',
            };
          }
        }
      } else {
        const confirmed = await markSending();
        if (confirmed) return confirmed;
        if (!hostResult) delivery = sendToHost();
      }
      if (delivery) hostResult = await delivery;
    }

    const settleNow = new Date().toISOString();
    async function saveHostResult() {
      const receipt = {
        ...(existingReceipt ?? {}),
        batchId,
        caller,
        host: routing.host,
        sessionId: routing.sessionId,
        agentId: routing.agentId,
        environment: routing.environment ?? null,
        now: Boolean(routing.now),
        payloadHash,
        textHash,
        messageText,
        createdAt: existingReceipt?.createdAt ?? settleNow,
        updatedAt: settleNow,
      };
      if (hostResult.ok) {
        receipt.requestId = hostResult.requestId;
        receipt.state = 'notified';
      } else if (hostResult.unconfirmed || hostResult.receiptExpired) {
        receipt.requestId = hostResult.receiptExpired
          ? (existingReceipt?.requestId ?? null)
          : (hostResult.requestId ?? existingReceipt?.requestId ?? null);
        receipt.state = hostResult.receiptExpired ? 'receipt_expired' : 'unconfirmed';
        receipt.errorReason = hostResult.reason ?? 'unconfirmed';
      } else if (hostResult.definiteNotSent) {
        receipt.requestId = existingReceipt?.requestId ?? null;
        receipt.state = 'failed_not_sent';
        receipt.errorReason = hostResult.reason ?? 'delivery_failed';
      } else {
        return;
      }
      const saved = saveDeliveryReceipt({ projectDir: projectReal, profileDir, projectId, receipt });
      await (hostResult.ok ? saved : saved.catch(() => {}));
    }

    const finalSaved = await retryAtomicChanges({
      changesFile,
      projectId,
      mutator: async current => {
        if (!replayMode) {
          const source = await readOptionalDoc(annotationsFile);
          current = syncCommentResolutions(current, source?.data, settleNow);
        }
        const currentBatch = (current.batches ?? []).find(b => b.batchId === batchId);
        // 在同一修改单事务内先确认归属，再写本机回执，避免迟到结果覆盖已接单、
        // 已完成或已废止的记录。宿主调用与等待均在本事务之外。
        if ([BATCH_STATUS.ACKED, BATCH_STATUS.DONE].includes(currentBatch?.status)) return current;
        requireOwner(currentBatch, delivery ? BATCH_STATUS.SENDING : BATCH_STATUS.PREPARING);
        await saveHostResult();

        const batches = (current.batches ?? []).map(batch => {
          if (batch.batchId !== batchId) return batch;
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
          if (hostResult.unconfirmed || hostResult.receiptExpired) {
            return {
              ...batch,
              status: BATCH_STATUS.UNCONFIRMED,
              deliveryState: 'notified_unconfirmed',
              hasHostReceipt: Boolean(hostResult.requestId ?? existingReceipt?.requestId),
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
          ? (current.items ?? []).map(item => (
              item.activeBatchId === batchId ? restoreItemFromNotSentBatch(item, settleNow) : item
            ))
          : current.items;

        return { ...current, items, batches };
      },
    });

    const annotationsRes = await readOptionalDoc(annotationsFile);
    const hydratedItems = hydrateItemsForView(finalSaved.data, annotationsRes?.data ?? null, { connectedAgents });
    const finalBatch = finalSaved.data.batches.find(b => b.batchId === batchId);
    const deliveries = await readAllDeliveryReceipts({ projectDir: projectReal, profileDir }).catch(() => ({}));
    const boardOwners = derivePersistedBoardOwners({ doc: finalSaved.data, deliveries });

    const isDelivered = [BATCH_STATUS.NOTIFIED, BATCH_STATUS.ACKED, BATCH_STATUS.DONE].includes(finalBatch.status);
    if (finalBatch.status === BATCH_STATUS.NOTIFIED) {
      applyNotifiedBatchPresence({
        presenceHub,
        doc: finalSaved.data,
        batch: finalBatch,
        connectedAgents,
      });
    }
    const statusCode = isDelivered
      ? 200
      : ((finalBatch.status === BATCH_STATUS.UNCONFIRMED)
          ? (replayMode ? 409 : 202)
          : (['terminal_unsupported', 'offline'].includes(finalBatch.errorReason) ? 422 : 502));

    return {
      ok: isDelivered,
      statusCode,
      projectId,
      batchId,
      deliveryState: finalBatch.deliveryState,
      reason: finalBatch.errorReason,
      message: finalBatch.errorMessage || `已通过 ${routing.host} 唤醒 ${routing.agentLabel}，等待 MCP 接单`,
      etag: finalSaved.etag,
      batch: finalBatch,
      boardOwners,
      data: { ...finalSaved.data, items: hydratedItems },
      summary: summarizeView(hydratedItems, finalSaved.data.batches),
    };
  } finally {
    activeInFlightDeliveries.delete(batchId);
  }
}

/**
 * 冻结待改项与新补评并经受支持的本地宿主通道主动通知绑定 Agent：
 * - 先以 preparing 持久化批次并做可恢复检查；
 * - 预检通过后落盘 sending 状态再调宿主，首次调用严禁传 --retry-request；
 * - 仅将宿主返回的真实 requestId 写入本机 profileDir 回执账本；
 * - 区分 failed_not_sent（确定未发出）与 notified_unconfirmed（已开始投递但未确认）。
 */
function resolveConnectedTarget(agent) {
  if (!agent) return null;
  if (!agent.sessionId) {
    return {
      ok: false,
      reason: 'channel_unavailable',
      message: `${agent.name || agent.agentId} 缺少有效的 Orca 会话身份，无法直接唤醒`,
    };
  }
  return {
    ok: true,
    agentId: agent.agentId,
    agentLabel: agent.name || agent.agentId,
    host: 'orca',
    sessionId: agent.sessionId,
    environment: 'local',
    now: false,
  };
}

function collectAgentTargets(primary, extraList) {
  const set = new Set();
  if (primary) set.add(primary);
  if (Array.isArray(extraList)) {
    for (const value of extraList) {
      if (value) set.add(value);
    }
  }
  return set;
}

function setsIntersect(a, b) {
  for (const value of a) {
    if (b.has(value)) return true;
  }
  return false;
}

function resolveDispatchRouting({
  profile,
  projectId,
  items = [],
  serviceId = null,
  targetAgentId = null,
  connectedAgents = [],
  boardOwners = null,
} = {}) {
  if (targetAgentId) {
    const connected = connectedAgents.find(agent => agent.agentId === targetAgentId);
    if (connected) return resolveConnectedTarget(connected);
    const bound = resolveBatchBinding({ profile, projectId, items, serviceId });
    if (bound.ok && bound.agentId === targetAgentId) return bound;
    return { ok: false, reason: 'unbound', message: `未找到已连接的 Agent (${targetAgentId})` };
  }
  const explicitBound = resolveBatchBinding({ profile, projectId, items, serviceId, includeDefault: false });
  if (explicitBound.ok) return explicitBound;
  if (explicitBound.reason !== 'unbound' && explicitBound.reason !== 'empty') return explicitBound;
  if (connectedAgents.length > 0) {
    const wakeable = connectedAgents.filter(agent => agent.sessionId);
    if (wakeable.length === 1) return resolveConnectedTarget(wakeable[0]);
    if (wakeable.length > 1) {
      const itemBoardIds = new Set(items.map(item => item.boardId ?? item.sceneId).filter(Boolean));
      const itemSceneIds = new Set(items.map(item => item.sceneId).filter(Boolean));
      const workingMatch = wakeable.filter(agent =>
        agent.working && (
          (agent.workingBoardId && itemBoardIds.has(agent.workingBoardId))
          || (agent.workingSceneId && itemSceneIds.has(agent.workingSceneId))
        ),
      );
      if (workingMatch.length === 1) return resolveConnectedTarget(workingMatch[0]);
      if (boardOwners && typeof boardOwners === 'object') {
        const persistedOwnerIds = new Set();
        for (const id of [...itemBoardIds, ...itemSceneIds]) {
          const owner = boardOwners[id];
          if (owner?.agentId) persistedOwnerIds.add(owner.agentId);
          if (owner?.sessionAgentId) persistedOwnerIds.add(owner.sessionAgentId);
        }
        const persistedMatches = wakeable.filter(agent => persistedOwnerIds.has(agent.agentId));
        if (persistedMatches.length === 1) return resolveConnectedTarget(persistedMatches[0]);
      }
      const ownedMatch = wakeable.filter(agent =>
        setsIntersect(collectAgentTargets(null, agent.ownedBoardIds), itemBoardIds)
        || setsIntersect(collectAgentTargets(null, agent.ownedSceneIds), itemSceneIds),
      );
      if (ownedMatch.length === 1) return resolveConnectedTarget(ownedMatch[0]);
      const lastMatch = wakeable.filter(agent =>
        setsIntersect(collectAgentTargets(agent.lastBoardId, agent.recentBoardIds), itemBoardIds)
        || setsIntersect(collectAgentTargets(agent.lastSceneId, agent.recentSceneIds), itemSceneIds),
      );
      if (lastMatch.length === 1) return resolveConnectedTarget(lastMatch[0]);
      const bound = resolveBatchBinding({ profile, projectId, items, serviceId });
      if (bound.ok) return bound;
      return { ok: false, reason: 'ambiguous', message: '有多个已连接的 Agent，请点选左下角头像指定发送对象' };
    }
  }
  return resolveBatchBinding({ profile, projectId, items, serviceId });
}

export async function notifyChanges({
  projectDir,
  profileDir,
  body = {},
  hostAdapter = createOrcaHostAdapter(),
  caller = 'miyoo-server',
  serverInstanceId = null,
  leaseMs = DEFAULT_INFLIGHT_LEASE_MS,
  mergeMaxAgeMs = DEFAULT_MERGE_MAX_AGE_MS,
  now = new Date().toISOString(),
  connectedAgents = [],
  presenceHub = null,
} = {}) {
  assertNoForbiddenCanvasFields(body);
  const allowedBodyKeys = new Set(['projectId', 'serviceId', 'sceneIds', 'itemIds', 'targetAgentId']);
  for (const key of Object.keys(body)) {
    if (!allowedBodyKeys.has(key)) reject(422, 'PATCH_INVALID', `通知参数无效：${key}`);
  }
  const { projectReal, projectId, changesFile, annotationsFile, canvasFile } = await assertSafeProjectDir(projectDir);
  assertProjectMatches(body.projectId, projectId);
  const profile = await readSafeProfile({ projectReal, profileDir, projectId });
  const deliveries = await readAllDeliveryReceipts({ projectDir: projectReal, profileDir }).catch(() => ({}));

  if (body.serviceId !== undefined && body.serviceId !== null && (typeof body.serviceId !== 'string' || !projectIdPattern.test(body.serviceId))) {
    reject(422, 'PATCH_INVALID', 'serviceId 格式无效');
  }
  if (body.sceneIds !== undefined && (!Array.isArray(body.sceneIds) || body.sceneIds.some(id => typeof id !== 'string' || !sceneIdPattern.test(id)))) {
    reject(422, 'PATCH_INVALID', 'sceneIds 格式无效');
  }
  if (body.itemIds !== undefined) {
    if (!Array.isArray(body.itemIds) || body.itemIds.some(id => typeof id !== 'string' || !id.length)) {
      reject(422, 'PATCH_INVALID', 'itemIds 格式无效');
    }
    if (body.itemIds.length === 0) {
      reject(422, 'PATCH_INVALID', 'itemIds 不能为空数组');
    }
  }

  let preparedBatch = null;
  let mergedResult = null;
  let routing = null;
  let messageText = '';
  let textHash = '';
  const batchId = `batch-${randomUUID().slice(0, 12)}`;
  const preflightCache = new Map();

  const lockResult = await lockBatchInFlightMutation({
    changesFile,
    annotationsFile,
    projectId,
    batchId,
    mutator: async current => {
      mergedResult = null;
      preparedBatch = null;
      const [annotationsRes, canvasRes, latestDeliveries] = await Promise.all([
        readOptionalDoc(annotationsFile),
        readOptionalDoc(canvasFile),
        profileDir
          ? readAllDeliveryReceipts({ projectDir: projectReal, profileDir }).catch(() => deliveries)
          : Promise.resolve(deliveries),
      ]);
      const canvas = canvasRes?.data ?? null;
      const annotations = annotationsRes?.data ?? null;
      const noteById = new Map((annotations?.items ?? []).map(note => [note.id, note]));

      const recovered = reconcileInFlightDoc(current, { serverInstanceId, now }).doc;
      const synced = syncDocumentWithAnnotations(recovered, { projectId, canvas, annotations, now });

      if (synced.batches.some(batch => batch.status === BATCH_STATUS.PREPARING || batch.status === BATCH_STATUS.SENDING)) {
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
          reject(409, 'UNCONFIRMED_BATCH_PENDING', '上一批消息暂未收到确认回执，请先重新确认或放弃重发后再通知', {
            batchId: pendingUnconfirmed.batchId,
          });
        }
        reject(422, 'EMPTY_DELIVERY', '当前没有需要通知的新增修改或新补评');
      }

      routing = resolveDispatchRouting({
        profile,
        projectId,
        items: deliverable,
        serviceId: body.serviceId ?? null,
        targetAgentId: typeof body.targetAgentId === 'string' && body.targetAgentId.trim() ? body.targetAgentId.trim() : null,
        connectedAgents,
        boardOwners: derivePersistedBoardOwners({ doc: synced, deliveries: latestDeliveries }),
      });
      if (!routing.ok) {
        reject(422, routing.reason.toUpperCase(), routing.message, {
          reason: routing.reason,
          deliveryState: 'failed_not_sent',
        });
      }
      assertHostAdapterSupported(routing, hostAdapter);

      const isBatchRead = targetBatchId => (
        Boolean(latestDeliveries?.[targetBatchId]?.readAt)
        || readBatchTimestamps.has(readBatchKey(projectId, targetBatchId))
      );

      // 若同一目标会话已有正在处理中的 acked 批次或已被 Agent 读走的 notified 批次，
      // 新直发作为下一批排队且绝不传 --now 打断当前轮工作。
      if (synced.batches.some(batch => (
        batch.agentId === routing.agentId
        && (
          batch.status === BATCH_STATUS.ACKED
          || (batch.status === BATCH_STATUS.NOTIFIED && isBatchRead(batch.batchId))
        )
      ))) {
        routing = { ...routing, now: false };
      }

      const nowMs = Date.parse(now) || Date.now();
      const isBatchExpired = candidate => {
        if (!Number.isFinite(mergeMaxAgeMs)) return false;
        const refTs = Date.parse(candidate.frozenAt ?? candidate.updatedAt ?? '');
        if (!Number.isFinite(refTs)) return false;
        return mergeMaxAgeMs <= 0 ? (nowMs - refTs) >= 0 : (nowMs - refTs) > mergeMaxAgeMs;
      };

      // 若同一目标会话已有尚未被 Agent 读走且未 ack、未超龄的 notified 批次（且宿主已受理回执），
      // 在确认目标会话仍存活后合并进该排队批次且不重复唤醒。
      const rawMergeCandidate = (() => {
        for (let idx = synced.batches.length - 1; idx >= 0; idx -= 1) {
          const candidate = synced.batches[idx];
          if (!candidate || candidate.status !== BATCH_STATUS.NOTIFIED) continue;
          if (!candidate.hasHostReceipt) continue;
          if (candidate.agentId !== routing.agentId) continue;
          if ((candidate.dispatchOptions?.host ?? 'orca') !== routing.host) continue;
          if ((candidate.dispatchOptions?.environment ?? null) !== (routing.environment ?? null)) continue;
          if (body.serviceId && candidate.serviceId && candidate.serviceId !== body.serviceId) continue;
          if (isBatchRead(candidate.batchId)) continue;
          if (isBatchExpired(candidate)) continue;
          const receipt = latestDeliveries?.[candidate.batchId] ?? null;
          if (profileDir && routing.sessionId) {
            if (!receipt || receipt.sessionId !== routing.sessionId) continue;
            if (['acked', 'done', 'superseded'].includes(receipt.state)) continue;
          }
          return candidate;
        }
        return null;
      })();

      let mergeCandidate = rawMergeCandidate;
      if (mergeCandidate && routing.sessionId && typeof hostAdapter?.inspectSession === 'function') {
        const cacheKey = `${routing.sessionId}:${routing.environment ?? ''}`;
        let preflight = preflightCache.get(cacheKey);
        if (!preflight) {
          try {
            preflight = await hostAdapter.inspectSession({
              sessionId: routing.sessionId,
              environment: routing.environment,
            });
          } catch (err) {
            preflight = {
              ok: false,
              definiteNotSent: true,
              unconfirmed: false,
              reason: 'preflight_failed',
              message: err?.message || '宿主会话预检异常，消息尚未发出',
            };
          }
          if (preflight && !preflight.ok) {
            preflight = {
              ...preflight,
              definiteNotSent: preflight.definiteNotSent !== false,
              unconfirmed: false,
            };
          }
          preflightCache.set(cacheKey, preflight);
        }
        if (preflight && !preflight.ok) {
          mergeCandidate = null;
        }
      }

      if (mergeCandidate) {
        const nextSnapById = new Map(deliverable.map(item => [item.id, makeFrozenSnapshotItem(item, noteById)]));
        const seenMerged = new Set();
        const nextFrozenItems = (mergeCandidate.frozenItems ?? []).map(fi => {
          if (nextSnapById.has(fi.id)) {
            seenMerged.add(fi.id);
            return nextSnapById.get(fi.id);
          }
          return fi;
        });
        for (const [id, snap] of nextSnapById.entries()) {
          if (!seenMerged.has(id)) nextFrozenItems.push(snap);
        }
        const mergedSceneIds = Array.from(new Set(nextFrozenItems.map(fi => fi.sceneId)));
        const mergedPayloadHash = hashDeliveryPayload({
          projectId,
          agentId: routing.agentId,
          frozenItems: nextFrozenItems,
        });
        const mergedBatch = {
          ...mergeCandidate,
          sceneIds: mergedSceneIds,
          payloadHash: mergedPayloadHash,
          frozenItems: nextFrozenItems,
          updatedAt: now,
        };
        const targetIds = new Set(deliverable.map(item => item.id));
        mergedResult = { batch: mergedBatch, annotations };
        return {
          ...synced,
          items: synced.items.map(item => (
            targetIds.has(item.id)
              ? {
                  ...item,
                  status: CHANGE_STATUS.NOTIFIED,
                  activeBatchId: mergedBatch.batchId,
                  pendingDeliveredRevision: item.revision ?? 1,
                  hasUnverifiedFollowUp: false,
                  updatedAt: now,
                }
              : item
          )),
          batches: synced.batches.map(b => (b.batchId === mergedBatch.batchId ? mergedBatch : b)),
        };
      }

      const frozenItems = deliverable.map(item => makeFrozenSnapshotItem(item, noteById));
      const payloadHash = hashDeliveryPayload({
        projectId,
        agentId: routing.agentId,
        frozenItems,
      });
      messageText = formatWakeupBatchMessage({
        projectId,
        projectName: profile?.name ?? null,
        batchId,
        agentId: routing.agentId,
        itemCount: frozenItems.length,
        sharedGuidances: frozenItems.map(buildSharedStyleGuidance).filter(Boolean),
      });
      textHash = hashDeliveryText(messageText);

      const targetIds = new Set(deliverable.map(item => item.id));
      const sceneIds = Array.from(new Set(deliverable.map(item => item.sceneId)));
      const leaseExpiresAt = new Date((Date.parse(now) || Date.now()) + leaseMs).toISOString();
      preparedBatch = {
        batchId,
        projectId,
        agentId: routing.agentId,
        agentLabel: routing.agentLabel,
        serviceId: body.serviceId ?? deliverable[0]?.serviceId ?? null,
        sceneIds,
        status: BATCH_STATUS.PREPARING,
        payloadHash,
        textHash,
        dispatchOptions: {
          host: routing.host,
          environment: routing.environment ?? null,
          now: Boolean(routing.now),
        },
        deliveryState: 'preparing',
        ownerInstanceId: serverInstanceId ?? null,
        ownerPid: process.pid,
        leaseExpiresAt,
        errorReason: null,
        errorMessage: null,
        hasHostReceipt: false,
        frozenAt: now,
        sendingAt: null,
        supersededAt: null,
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

  if (mergedResult) {
    activeInFlightDeliveries.delete(batchId);
    const mergedBatch = mergedResult.batch;
    const existingReceipt = deliveries?.[mergedBatch.batchId]
      ?? await readDeliveryReceipt({ projectDir: projectReal, profileDir, batchId: mergedBatch.batchId }).catch(() => null);
    if (existingReceipt) {
      await saveDeliveryReceipt({
        projectDir: projectReal,
        profileDir,
        projectId,
        receipt: {
          ...existingReceipt,
          payloadHash: mergedBatch.payloadHash,
          updatedAt: now,
        },
      }).catch(() => {});
    }
    const hydratedItems = hydrateItemsForView(lockResult.data, mergedResult.annotations, { connectedAgents });
    const updatedDeliveries = await readAllDeliveryReceipts({ projectDir: projectReal, profileDir }).catch(() => deliveries);
    const boardOwners = derivePersistedBoardOwners({ doc: lockResult.data, deliveries: updatedDeliveries });
    applyNotifiedBatchPresence({
      presenceHub,
      doc: lockResult.data,
      batch: mergedBatch,
      connectedAgents,
    });
    return {
      ok: true,
      statusCode: 200,
      merged: true,
      wakeupSkipped: true,
      projectId,
      batchId: mergedBatch.batchId,
      deliveryState: mergedBatch.deliveryState ?? 'notified',
      reason: null,
      message: `已合并入 ${routing.agentLabel} 的待接单队列`,
      etag: lockResult.etag,
      batch: mergedBatch,
      boardOwners,
      data: { ...lockResult.data, items: hydratedItems },
      summary: summarizeView(hydratedItems, lockResult.data.batches),
    };
  }

  return executeHostDeliveryAndSettle({
    projectReal,
    profileDir,
    projectId,
    changesFile,
    annotationsFile,
    hasComments: preparedBatch.frozenItems.some(item => item.kind === 'comment'),
    batchId: preparedBatch.batchId,
    routing,
    messageText,
    textHash,
    payloadHash: preparedBatch.payloadHash,
    caller,
    retryRequestId: null,
    runPreflight: true,
    hostAdapter,
    existingReceipt: { createdAt: preparedBatch.frozenAt },
    serverInstanceId,
    leaseMs,
    replayMode: false,
    precomputedPreflight: routing.sessionId
      ? (preflightCache.get(`${routing.sessionId}:${routing.environment ?? ''}`) ?? null)
      : null,
    connectedAgents,
    presenceHub,
  });
}

/**
 * 幂等重试 / 重放已有批次：
 * - 仅当同调用方、同宿主、同会话、同发送选项（environment/now）、同文本哈希且本机保存真实 requestId 时才传 --retry-request；
 * - 严格原样复用首发时保存的 messageText/environment/now，绝不重新拼接变样命令；
 * - 若原批次未确认且缺失 requestId 或回执过期/目标变更，拒绝盲发第二条消息。
 */
export async function retryBatchDelivery({
  projectDir,
  profileDir,
  body = {},
  hostAdapter = createOrcaHostAdapter(),
  caller = 'miyoo-server',
  serverInstanceId = null,
  leaseMs = DEFAULT_INFLIGHT_LEASE_MS,
  now = new Date().toISOString(),
  connectedAgents = [],
  presenceHub = null,
} = {}) {
  assertNoForbiddenCanvasFields(body);
  const { projectId: reqProjectId, batchId } = body;
  if (typeof batchId !== 'string' || !batchId.trim()) {
    reject(422, 'PATCH_INVALID', '重试需要指定 batchId');
  }

  const { projectReal, projectId, changesFile, annotationsFile, canvasFile } = await assertSafeProjectDir(projectDir);
  assertProjectMatches(reqProjectId, projectId);
  const profile = await readSafeProfile({ projectReal, profileDir, projectId });

  let changesRes = await readOptionalDoc(changesFile);
  if (!changesRes) reject(404, 'BATCH_NOT_FOUND', '修改单不存在');
  const staleCheck = reconcileInFlightDoc(changesRes.data, { serverInstanceId, now });
  if (staleCheck.changed) {
    changesRes = await retryAtomicChanges({
      changesFile,
      projectId,
      mutator: current => reconcileInFlightDoc(current, { serverInstanceId, now }).doc,
    });
  }

  const batch = (changesRes.data.batches ?? []).find(b => b.batchId === batchId);
  if (!batch) reject(404, 'BATCH_NOT_FOUND', `找不到批次：${batchId}`);

  if (batch.status === BATCH_STATUS.NOTIFIED || batch.status === BATCH_STATUS.ACKED || batch.status === BATCH_STATUS.DONE) {
    return confirmedRetryResult(projectId, batch, changesRes.etag);
  }
  if (batch.status === BATCH_STATUS.PREPARING || batch.status === BATCH_STATUS.SENDING) {
    reject(409, 'IN_FLIGHT', '该批次正在投递中，请勿重复重试');
  }
  if (batch.status === BATCH_STATUS.SUPERSEDED) {
    reject(409, 'BATCH_SUPERSEDED', '该批次已被废止失效，请重新发起通知');
  }
  if (![BATCH_STATUS.UNCONFIRMED, BATCH_STATUS.DELIVERY_FAILED].includes(batch.status)) {
    reject(409, 'BATCH_NOT_RETRYABLE', `当前批次状态 (${batch.status}) 不支持重试`);
  }

  let routing = resolveDispatchRouting({
    profile,
    projectId,
    items: batch.frozenItems ?? [],
    serviceId: batch.serviceId ?? null,
    targetAgentId: batch.agentId ?? null,
    connectedAgents,
  });
  if (!routing.ok) {
    reject(422, routing.reason.toUpperCase(), routing.message, { reason: routing.reason });
  }
  assertHostAdapterSupported(routing, hostAdapter);
  if (routing.agentId !== batch.agentId) {
    reject(409, 'REPLAY_TARGET_MISMATCH', '当前绑定 Agent 已变化，禁止向新目标重放旧批次');
  }

  const receipt = await readDeliveryReceipt({ projectDir: projectReal, profileDir, batchId });
  let retryRequestId = null;
  let messageText = '';
  let textHash = '';
  let dispatchRouting = routing;
  let runPreflight = false;

  if (batch.status === BATCH_STATUS.UNCONFIRMED) {
    const expectedTextHash = batch.textHash ?? (receipt?.textHash ?? '');
    if (batch.dispatchOptions) {
      if (
        batch.dispatchOptions.host !== routing.host
        || (batch.dispatchOptions.environment ?? null) !== (routing.environment ?? null)
        || Boolean(batch.dispatchOptions.now) !== Boolean(routing.now)
      ) {
        reject(409, 'REPLAY_MISMATCH', '宿主或发送选项（host/environment/now）与首发不一致，已拒绝盲发重放', {
          reason: 'replay_mismatch',
          deliveryState: 'notified_unconfirmed',
          batchId,
        });
      }
    }
    if (!canReplayHostDelivery(receipt, {
      caller,
      host: routing.host,
      sessionId: routing.sessionId,
      environment: routing.environment ?? null,
      now: Boolean(routing.now),
      payloadHash: batch.payloadHash,
      textHash: expectedTextHash,
    })) {
      const reason = receipt?.state === 'receipt_expired'
        ? 'receipt_expired'
        : (receipt?.requestId ? 'replay_mismatch' : 'receipt_missing');
      reject(409, reason.toUpperCase(), '缺少与当前发送一致的有效确认回执，为避免重复发送已拦截本次重发', {
        reason,
        deliveryState: 'notified_unconfirmed',
        batchId,
      });
    }
    retryRequestId = receipt.requestId;
    messageText = receipt.messageText;
    textHash = receipt.textHash;
    dispatchRouting = {
      ...routing,
      environment: receipt.environment ?? null,
      now: Boolean(receipt.now),
    };

    await lockBatchInFlightMutation({
      changesFile,
      projectId,
      batchId,
      mutator: current => {
        const curBatch = (current.batches ?? []).find(b => b.batchId === batchId);
        if (!curBatch || curBatch.status !== BATCH_STATUS.UNCONFIRMED) {
          reject(409, 'IN_FLIGHT', '该批次状态已变更或正在重放中');
        }
        return {
          ...current,
          batches: (current.batches ?? []).map(b => (b.batchId === batchId
            ? {
                ...b,
                status: BATCH_STATUS.SENDING,
                deliveryState: 'sending',
                ownerInstanceId: serverInstanceId,
                ownerPid: process.pid,
                leaseExpiresAt: new Date(Date.now() + leaseMs).toISOString(),
                updatedAt: now,
              }
            : b)),
        };
      },
    });
  } else {
    // failed_not_sent：确认先前未曾发出，必须在同一原子事务内校验整批归属、状态、版本及是否有更新批次认领。
    runPreflight = true;
    const batchFrozenItems = batch.frozenItems ?? [];
    messageText = formatWakeupBatchMessage({
      projectId,
      projectName: profile?.name ?? null,
      batchId,
      agentId: routing.agentId,
      itemCount: batchFrozenItems.length,
      sharedGuidances: batchFrozenItems.map(buildSharedStyleGuidance).filter(Boolean),
    });
    textHash = hashDeliveryText(messageText);

    await lockBatchInFlightMutation({
      changesFile,
      annotationsFile,
      projectId,
      batchId,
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

        const curBatchIndex = (synced.batches ?? []).findIndex(b => b.batchId === batchId);
        const curBatch = curBatchIndex >= 0 ? synced.batches[curBatchIndex] : null;
        if (!curBatch) reject(404, 'BATCH_NOT_FOUND', `找不到批次：${batchId}`);
        if (curBatch.status === BATCH_STATUS.SUPERSEDED) {
          reject(409, 'BATCH_SUPERSEDED', '该批次已被废止失效，请重新发起通知');
        }
        if (curBatch.status === BATCH_STATUS.PREPARING || curBatch.status === BATCH_STATUS.SENDING) {
          reject(409, 'IN_FLIGHT', '该批次正在投递中，请勿重复重试');
        }
        if (curBatch.status !== BATCH_STATUS.DELIVERY_FAILED) {
          reject(409, 'IN_FLIGHT', '该批次状态已变化，无法重试');
        }

        const frozenItems = curBatch.frozenItems ?? [];
        const targetIds = new Set(frozenItems.map(fi => fi.id));
        const frozenRevisionById = new Map(frozenItems.map(fi => [fi.id, fi.revision ?? 1]));
        const itemById = new Map((synced.items ?? []).filter(Boolean).map(it => [it.id, it]));

        for (let idx = 0; idx < (synced.batches ?? []).length; idx++) {
          const otherBatch = synced.batches[idx];
          if (!otherBatch || otherBatch.batchId === batchId) continue;
          const overlaps = (otherBatch.frozenItems ?? []).some(fi => targetIds.has(fi.id));
          if (!overlaps) continue;
          const isOlderInFlightBatch = [
            BATCH_STATUS.PREPARING,
            BATCH_STATUS.SENDING,
            BATCH_STATUS.UNCONFIRMED,
          ].includes(otherBatch.status);
          if (idx > curBatchIndex || isOlderInFlightBatch) {
            reject(409, 'BATCH_SUPERSEDED', '原批次中已有条目被后续更新批次认领，该旧失败批次已永久失效');
          }
        }

        for (const fi of frozenItems) {
          const item = itemById.get(fi.id);
          const expectedRev = frozenRevisionById.get(fi.id) ?? 1;
          if (!item) {
            reject(409, 'BATCH_SUPERSEDED', `原条目 ${fi.id} 已不存在，旧批次已失效`);
          }
          if (item.legacyResolved) {
            reject(409, 'BATCH_SUPERSEDED', `条目 ${item.id} 已处理，旧批次已失效`);
          }
          if (item.removedFromSource || item.anchorState === 'removed' || item.anchorState === 'missing' || item.anchorState === 'orphaned') {
            reject(409, 'BATCH_SUPERSEDED', `条目 ${item.id} 当前处于 ${item.anchorState ?? 'removed'} 状态，旧批次已失效`);
          }
          if (item.activeBatchId !== null && item.activeBatchId !== undefined) {
            reject(409, 'BATCH_SUPERSEDED', `条目 ${item.id} 当前归属批次 ${item.activeBatchId}，禁止重发旧失败批次`);
          }
          if (item.status !== CHANGE_STATUS.PENDING) {
            reject(409, 'BATCH_SUPERSEDED', `条目 ${item.id} 状态为 ${item.status}，禁止重试旧失败批次`);
          }
          if ((item.revision ?? 1) !== expectedRev) {
            reject(409, 'BATCH_SUPERSEDED', '原条目已发生新修改，请重新发起通知而非重试旧批次');
          }
          if ((item.deliveredRevision ?? 0) >= expectedRev) {
            reject(409, 'BATCH_SUPERSEDED', `条目 ${item.id} 修订版 ${expectedRev} 已被后续批次投递，旧批次已失效`);
          }
        }

        return {
          ...synced,
          items: (synced.items ?? []).map(item => {
            if (!targetIds.has(item.id)) return item;
            const frozenRev = frozenRevisionById.get(item.id) ?? (item.revision ?? 1);
            return {
              ...item,
              status: CHANGE_STATUS.NOTIFIED,
              activeBatchId: batchId,
              pendingDeliveredRevision: frozenRev,
              hasUnverifiedFollowUp: (item.revision ?? 1) > frozenRev,
              updatedAt: now,
            };
          }),
          batches: (synced.batches ?? []).map(b => (b.batchId === batchId
            ? {
                ...b,
                status: BATCH_STATUS.PREPARING,
                deliveryState: 'preparing',
                textHash,
                dispatchOptions: {
                  host: routing.host,
                  environment: routing.environment ?? null,
                  now: Boolean(routing.now),
                },
                ownerInstanceId: serverInstanceId ?? null,
                ownerPid: process.pid,
                leaseExpiresAt: new Date(Date.now() + leaseMs).toISOString(),
                updatedAt: now,
              }
            : b)),
        };
      },
    });
  }

  return executeHostDeliveryAndSettle({
    projectReal,
    profileDir,
    projectId,
    changesFile,
    annotationsFile,
    hasComments: batch.frozenItems.some(item => item.kind === 'comment'),
    batchId,
    routing: dispatchRouting,
    messageText,
    textHash,
    payloadHash: batch.payloadHash,
    caller,
    retryRequestId,
    runPreflight,
    hostAdapter,
    existingReceipt: receipt ?? { createdAt: batch.frozenAt },
    serverInstanceId,
    leaseMs,
    replayMode: batch.status === BATCH_STATUS.UNCONFIRMED,
    connectedAgents,
  });
}

/**
 * 显式废止未确认（unconfirmed）批次的安全恢复入口：
 * - 必须携带 If-Match ETag 与用户显式风险确认（confirmDuplicateRisk: true 或 confirm: true）；
 * - 严格校对当前条目状态与接单情况：若 Agent 已接单/回执则拒绝废止；
 * - 将旧批次置为 superseded 使其在 MCP 彻底失效，并回收 activeBatchId 以便安全重发；
 * - 可选 renotify: true 在废止后立即发起新一轮通知。
 */
export async function supersedeUnconfirmedBatch({
  projectDir,
  profileDir,
  expectedEtag,
  body = {},
  hostAdapter = createOrcaHostAdapter(),
  caller = 'miyoo-server',
  serverInstanceId = null,
  leaseMs = DEFAULT_INFLIGHT_LEASE_MS,
  connectedAgents = [],
  presenceHub = null,
  now = new Date().toISOString(),
} = {}) {
  assertNoForbiddenCanvasFields(body);
  const { projectId: reqProjectId, batchId, confirmDuplicateRisk, confirm, renotify = false } = body;
  if (typeof batchId !== 'string' || !batchId.trim()) {
    reject(422, 'PATCH_INVALID', '废止未确认批次必须指定 batchId');
  }
  if (confirmDuplicateRisk !== true && confirm !== true) {
    reject(422, 'CONFIRMATION_REQUIRED', '废止未确认批次可能引发重复送达风险，必须显式确认 confirmDuplicateRisk: true');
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

  const result = await saveChangesWithEtag({
    changesFile,
    projectId,
    expectedEtag,
    mutator: current => {
      const recovered = reconcileInFlightDoc(current, { serverInstanceId, now }).doc;
      const synced = syncDocumentWithAnnotations(recovered, { projectId, canvas, annotations, now });
      const batchIndex = (synced.batches ?? []).findIndex(b => b.batchId === batchId);
      if (batchIndex < 0) reject(404, 'BATCH_NOT_FOUND', `找不到批次：${batchId}`);
      const batch = synced.batches[batchIndex];

      if (batch.status === BATCH_STATUS.PREPARING || batch.status === BATCH_STATUS.SENDING) {
        reject(409, 'IN_FLIGHT', '批次仍在投递中，请等待结算后再处理');
      }
      if ([BATCH_STATUS.ACKED, BATCH_STATUS.DONE].includes(batch.status)) {
        reject(409, 'BATCH_ALREADY_ACKED', 'Agent 已接单或完成回执，不能废止该批次');
      }
      if (batch.status === BATCH_STATUS.SUPERSEDED) {
        reject(409, 'BATCH_SUPERSEDED', '该批次已被废止，无需重复操作');
      }
      if (batch.status !== BATCH_STATUS.UNCONFIRMED) {
        reject(409, 'BATCH_NOT_SUPERSEDABLE', `仅未确认（unconfirmed）批次允许确认风险后废止，当前状态：${batch.status}`);
      }

      const frozenRevisionById = new Map((batch.frozenItems ?? []).map(fi => [fi.id, fi.revision]));
      for (const item of synced.items) {
        if (item.activeBatchId === batchId && item.status !== CHANGE_STATUS.NOTIFIED) {
          reject(409, 'BATCH_ALREADY_ACKED', `条目 ${item.id} 状态已推进为 ${item.status}，不能废止该批次`);
        }
      }

      const nextBatches = [...synced.batches];
      nextBatches[batchIndex] = {
        ...batch,
        status: BATCH_STATUS.SUPERSEDED,
        deliveryState: 'superseded',
        supersededAt: now,
        errorReason: 'superseded_by_user',
        errorMessage: '用户已确认重复送达风险并废止该未确认批次',
        updatedAt: now,
      };

      const nextItems = synced.items.map(item => {
        if (item.activeBatchId !== batchId) return item;
        const frozenRev = frozenRevisionById.get(item.id);
        const restored = restoreItemFromNotSentBatch(item, now);
        if (frozenRev !== undefined && (item.revision ?? 1) > frozenRev) {
          return {
            ...restored,
            hasUnverifiedFollowUp: true,
          };
        }
        return restored;
      });

      return { ...synced, items: nextItems, batches: nextBatches };
    },
  });

  const existingReceipt = await readDeliveryReceipt({ projectDir: projectReal, profileDir, batchId }).catch(() => null);
  if (existingReceipt) {
    await saveDeliveryReceipt({
      projectDir: projectReal,
      profileDir,
      projectId,
      receipt: {
        ...existingReceipt,
        state: 'superseded',
        errorReason: 'superseded_by_user',
        updatedAt: now,
      },
    }).catch(() => {});
  }

  if (renotify) {
    const nextNotification = await notifyChanges({
      projectDir: projectReal,
      profileDir,
      body: {
        ...(reqProjectId !== undefined ? { projectId: reqProjectId } : {}),
        ...(body.serviceId ? { serviceId: body.serviceId } : {}),
        ...(body.sceneIds ? { sceneIds: body.sceneIds } : {}),
        ...(body.itemIds ? { itemIds: body.itemIds } : {}),
      },
      hostAdapter,
      caller,
      serverInstanceId,
      leaseMs,
      connectedAgents,
      now: new Date().toISOString(),
    });
    return {
      ...nextNotification,
      supersededBatchId: batchId,
    };
  }

  const hydratedItems = hydrateItemsForView(result.data, annotations, { connectedAgents });
  return {
    ok: true,
    statusCode: 200,
    projectId,
    supersededBatchId: batchId,
    etag: result.etag,
    batch: result.data.batches.find(b => b.batchId === batchId),
    data: { ...result.data, items: hydratedItems },
    summary: summarizeView(hydratedItems, result.data.batches),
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
        } else if (item.legacyResolved || item.status !== CHANGE_STATUS.DONE || item.hasUnverifiedFollowUp || (item.revision ?? 1) > (item.deliveredRevision ?? 0)) {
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

  const hydratedItems = hydrateItemsForView(result.data, nextAnnotations, { connectedAgents });
  return {
    projectId,
    verifiedIds,
    etag: result.etag,
    data: { ...result.data, items: hydratedItems },
    summary: summarizeView(hydratedItems, result.data.batches),
  };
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
    boardOwners: derivePersistedBoardOwners({ doc: result.data, deliveries }),
    data: { ...result.data, items: hydratedItems },
    summary: summarizeView(hydratedItems, result.data.batches),
  };
}

/**
 * 基于受信任的启动上下文（MCP 进程的 agentId/sessionId）校验调用方与本机绑定一致；
 * 绝不信任仅由工具参数自报的 agentId。
 */
async function findBatchMatch({ projectDir, profileDir, batches, trustedCaller, batchId = null }) {
  const trustedAgentId = typeof trustedCaller?.agentId === 'string' && trustedCaller.agentId.trim()
    ? trustedCaller.agentId.trim()
    : null;
  const trustedSessionId = typeof trustedCaller?.sessionId === 'string' && trustedCaller.sessionId.trim()
    ? trustedCaller.sessionId.trim()
    : null;
  if (!Array.isArray(batches) || !batches.length) return null;

  const activeStatuses = new Set([
    BATCH_STATUS.SENDING,
    BATCH_STATUS.NOTIFIED,
    BATCH_STATUS.ACKED,
    BATCH_STATUS.UNCONFIRMED,
  ]);
  const candidates = batchId
    ? batches.filter(batch => batch?.batchId === batchId)
    : [
      ...batches.filter(batch => batch?.agentId && activeStatuses.has(batch.status)).reverse(),
      ...batches.filter(batch => batch?.agentId && !activeStatuses.has(batch.status)).reverse(),
    ];

  for (const batch of candidates) {
    if (!batch?.agentId) continue;
    if (trustedAgentId && batch.agentId !== trustedAgentId) continue;
    const receipt = await readDeliveryReceipt({ projectDir, profileDir, batchId: batch.batchId }).catch(() => null);
    if (trustedAgentId) {
      if (receipt?.sessionId && receipt.sessionId !== trustedSessionId) continue;
      if (!trustedSessionId && batch.agentId.startsWith('orca-')) continue;
      return {
        ok: true,
        agentId: batch.agentId,
        agentLabel: batch.agentLabel || batch.agentId,
        host: 'orca',
        sessionId: trustedSessionId ?? receipt?.sessionId ?? null,
        environment: 'local',
        now: false,
      };
    }
    if (trustedSessionId && (receipt?.sessionId === trustedSessionId || batch.agentId === trustedSessionId)) {
      return {
        ok: true,
        agentId: batch.agentId,
        agentLabel: batch.agentLabel || batch.agentId,
        host: 'orca',
        sessionId: trustedSessionId,
        environment: 'local',
        now: false,
      };
    }
  }
  return null;
}

function assertAuthorizedBoundAgent({ profile, projectId, requestedProjectId, agentId, trustedCaller, dynamicMatch = null }) {
  assertProjectMatches(requestedProjectId, projectId);
  const trustedAgentId = typeof trustedCaller?.agentId === 'string' && trustedCaller.agentId.trim()
    ? trustedCaller.agentId.trim()
    : null;
  const trustedSessionId = typeof trustedCaller?.sessionId === 'string' && trustedCaller.sessionId.trim()
    ? trustedCaller.sessionId.trim()
    : null;
  if (!trustedAgentId && !trustedSessionId) {
    reject(403, 'CALLER_IDENTITY_REQUIRED', '缺少受信任的 Agent 启动身份上下文（agentId 或 sessionId），拒绝调用参数自报身份');
  }

  const collected = collectBoundAgents({ profile, projectId });
  if (!collected.ok) {
    if (dynamicMatch) {
      if (agentId !== undefined && agentId !== null && String(agentId).trim() && String(agentId).trim() !== dynamicMatch.agentId) {
        reject(403, 'AGENT_IDENTITY_MISMATCH', `调用参数 agentId (${agentId}) 与受信任启动身份 (${dynamicMatch.agentId}) 不一致`);
      }
      return dynamicMatch;
    }
    reject(403, collected.reason.toUpperCase(), collected.message);
  }

  if (trustedAgentId) {
    if (agentId !== undefined && agentId !== null && String(agentId).trim() && String(agentId).trim() !== trustedAgentId) {
      reject(403, 'AGENT_IDENTITY_MISMATCH', `调用参数 agentId (${agentId}) 与受信任启动身份 (${trustedAgentId}) 不一致`);
    }
    const bound = collected.agents.get(trustedAgentId);
    if (!bound) {
      if (dynamicMatch) {
        return dynamicMatch;
      }
      reject(403, 'AGENT_UNBOUND', `Agent "${trustedAgentId}" 未绑定到当前项目 (${projectId})，拒绝越权读取或回执`);
    }
    if (!bound.ok) {
      reject(403, bound.reason.toUpperCase(), bound.message);
    }
    if (trustedSessionId && bound.sessionId !== trustedSessionId) {
      reject(403, 'SESSION_MISMATCH', `当前会话 (${trustedSessionId}) 与绑定会话不一致，拒绝越权操作`);
    }
    return bound;
  }

  const sessionMatches = [];
  for (const candidate of collected.agents.values()) {
    if (candidate.ok && candidate.sessionId === trustedSessionId) {
      sessionMatches.push(candidate);
    } else if (!candidate.ok) {
      // 如果绑定的唯一目标本身是终端或歧义绑定且对应同一会话，保留明确拒绝原因。
    }
  }
  if (!sessionMatches.length) {
    if (dynamicMatch) {
      if (agentId !== undefined && agentId !== null && String(agentId).trim() && String(agentId).trim() !== dynamicMatch.agentId) {
        reject(403, 'AGENT_IDENTITY_MISMATCH', `调用参数 agentId (${agentId}) 与受信任启动身份 (${dynamicMatch.agentId}) 不一致`);
      }
      return dynamicMatch;
    }
    reject(403, 'AGENT_UNBOUND', `当前会话 (${trustedSessionId}) 未绑定为当前项目 (${projectId}) 的聊天 Agent`);
  }
  const requestedAgentId = agentId !== undefined && agentId !== null && String(agentId).trim()
    ? String(agentId).trim()
    : null;
  if (requestedAgentId) {
    if (dynamicMatch && requestedAgentId === dynamicMatch.agentId) {
      return dynamicMatch;
    }
    const exact = sessionMatches.find(candidate => candidate.agentId === requestedAgentId);
    if (exact) return exact;
    const expectedIds = [
      ...sessionMatches.map(candidate => candidate.agentId),
      ...(dynamicMatch && !sessionMatches.some(c => c.agentId === dynamicMatch.agentId) ? [dynamicMatch.agentId] : []),
    ];
    reject(403, 'AGENT_IDENTITY_MISMATCH', `调用参数 agentId (${agentId}) 与当前会话绑定身份 (${expectedIds.join(' / ')}) 不一致`);
  }
  if (dynamicMatch) {
    return dynamicMatch;
  }
  if (sessionMatches.length > 1) {
    reject(403, 'AMBIGUOUS', '当前会话关联了多个不同 agentId，请在启动参数明确指定 agentId');
  }
  return sessionMatches[0];
}

/**
 * MCP 工具：miyoo_get_changes
 * 仅允许绑定到当前项目的聊天 Agent 读取已授权并开始投递/已通知的冻结批次快照；
 * 绝不返回未送出草稿、preparing 中间态或已废止批次。
 */
export async function agentGetChanges({
  projectDir,
  profileDir,
  agentId,
  trustedCaller = null,
  projectId: reqProjectId,
  batchId,
  now = new Date().toISOString(),
} = {}) {
  const { projectReal, projectId, changesFile } = await assertSafeProjectDir(projectDir);
  const profile = await readSafeProfile({ projectReal, profileDir, projectId });
  const changesRes = await readOptionalDoc(changesFile);
  const doc = changesRes?.data ?? emptyChangesDoc(projectId);
  const dynamicMatch = await findBatchMatch({ projectDir: projectReal, profileDir, batches: doc.batches ?? [], trustedCaller, batchId });
  const bound = assertAuthorizedBoundAgent({
    profile,
    projectId,
    requestedProjectId: reqProjectId,
    agentId,
    trustedCaller,
    dynamicMatch,
  });
  if (doc.projectId !== projectId) {
    reject(403, 'PROJECT_MISMATCH', '修改单 projectId 与当前工作区不一致');
  }

  const recordNotifiedRead = async batches => {
    const notified = (batches ?? []).filter(entry => entry && entry.status === BATCH_STATUS.NOTIFIED);
    if (!notified.length) return;
    for (const entry of notified) {
      const key = readBatchKey(projectId, entry.batchId);
      if (!readBatchTimestamps.has(key)) {
        readBatchTimestamps.set(key, now);
      }
    }
    if (profileDir) {
      await markDeliveryBatchesRead({
        projectDir: projectReal,
        profileDir,
        projectId,
        batches: notified,
        readAt: now,
      });
    }
  };

  const readableStatuses = new Set([
    BATCH_STATUS.SENDING,
    BATCH_STATUS.NOTIFIED,
    BATCH_STATUS.ACKED,
    BATCH_STATUS.UNCONFIRMED,
    BATCH_STATUS.DONE,
  ]);
  if (batchId !== undefined) {
    const batch = (doc.batches ?? []).find(entry => entry.batchId === batchId);
    if (!batch) {
      reject(404, 'BATCH_NOT_FOUND', `找不到冻结批次 ${batchId}（请确认已点击「通知 Agent 修改」）`);
    }
    if (batch.agentId !== bound.agentId) {
      reject(403, 'AGENT_MISMATCH', `批次 ${batchId} 归属其他已绑定 Agent，拒绝跨目标读取`);
    }
    if (batch.status === BATCH_STATUS.SUPERSEDED) {
      reject(409, 'BATCH_SUPERSEDED', `批次 ${batchId} 已被废止失效，请改取最新活动批次`);
    }
    if (!readableStatuses.has(batch.status)) {
      reject(409, 'BATCH_NOT_DISPATCHED', `批次 ${batchId} 状态为 ${batch.status}，未开始投递或已取消`);
    }
    await recordNotifiedRead([batch]);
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
        items: attachSharedStyleGuidance(batch.frozenItems),
      },
    };
  }

  const activeStatuses = new Set([
    BATCH_STATUS.SENDING,
    BATCH_STATUS.NOTIFIED,
    BATCH_STATUS.ACKED,
    BATCH_STATUS.UNCONFIRMED,
  ]);
  const matchingBatches = (doc.batches ?? [])
    .filter(batch => batch.agentId === bound.agentId && activeStatuses.has(batch.status));
  await recordNotifiedRead(matchingBatches);
  const matching = matchingBatches
    .map(batch => ({
      batchId: batch.batchId,
      status: batch.status,
      serviceId: batch.serviceId ?? null,
      sceneIds: batch.sceneIds ?? [],
      frozenAt: batch.frozenAt,
      payloadHash: batch.payloadHash,
      items: attachSharedStyleGuidance(batch.frozenItems),
    }));

  return {
    projectId,
    agentId: bound.agentId,
    batches: matching,
  };
}

/**
 * MCP 工具：miyoo_ack_changes
 * 仅在绑定 Agent 显式接单时推进已开始投递/已通知的批次与条目至 acked，幂等重复接单不重复累计 ackedCount。
 */
export async function agentAckChanges({
  projectDir,
  profileDir,
  agentId,
  trustedCaller = null,
  projectId: reqProjectId,
  batchId,
  payloadHash,
  note = '',
  now = new Date().toISOString(),
  presenceHub = null,
  onPresence = null,
} = {}) {
  if (typeof batchId !== 'string' || !batchId.trim()) {
    reject(422, 'PATCH_INVALID', 'miyoo_ack_changes 必须提供 batchId');
  }
  const { projectReal, projectId, changesFile, annotationsFile } = await assertSafeProjectDir(projectDir);
  const profile = await readSafeProfile({ projectReal, profileDir, projectId });
  const existingChanges = await readOptionalDoc(changesFile);
  const dynamicMatch = await findBatchMatch({ projectDir: projectReal, profileDir, batches: existingChanges?.data?.batches ?? [], trustedCaller, batchId });
  const bound = assertAuthorizedBoundAgent({
    profile,
    projectId,
    requestedProjectId: reqProjectId,
    agentId,
    trustedCaller,
    dynamicMatch,
  });

  let ackedCount = 0;
  let idempotent = false;
  const saved = await retryAtomicChanges({
    changesFile,
    projectId,
    mutator: async current => {
      const source = await readOptionalDoc(annotationsFile);
      current = syncCommentResolutions(current, source?.data, now);
      ackedCount = 0;
      idempotent = false;
      const batchIndex = (current.batches ?? []).findIndex(entry => entry.batchId === batchId);
      if (batchIndex < 0) reject(404, 'BATCH_NOT_FOUND', `找不到冻结批次 ${batchId}`);
      const batch = current.batches[batchIndex];
      if (batch.agentId !== bound.agentId) {
        reject(403, 'AGENT_MISMATCH', `批次 ${batchId} 归属其他 Agent，拒绝接单`);
      }
      if (batch.status === BATCH_STATUS.SUPERSEDED) {
        reject(409, 'BATCH_SUPERSEDED', `批次 ${batchId} 已被废止失效，拒绝接单`);
      }
      if (![BATCH_STATUS.SENDING, BATCH_STATUS.NOTIFIED, BATCH_STATUS.UNCONFIRMED, BATCH_STATUS.ACKED, BATCH_STATUS.DONE].includes(batch.status)) {
        reject(409, 'BATCH_NOT_DISPATCHED', `批次 ${batchId} 当前状态 (${batch.status}) 不允许接单`);
      }
      if (payloadHash !== undefined) {
        if (typeof payloadHash !== 'string' || !payloadHash || payloadHash !== batch.payloadHash) {
          reject(409, 'BATCH_PAYLOAD_CHANGED', '批次内容已在接单前变更，请重新调用 miyoo_get_changes 核对最新 items 与 payloadHash 后再接单', {
            batchId: batch.batchId,
            payloadHash: batch.payloadHash,
            items: attachSharedStyleGuidance(batch.frozenItems),
          });
        }
      }
      if (batch.status === BATCH_STATUS.DONE) {
        idempotent = true;
        return current;
      }

      const frozenIds = new Set((batch.frozenItems ?? []).map(fi => fi.id));
      const nextItems = (current.items ?? []).map(item => {
        if (item.activeBatchId !== batchId && !frozenIds.has(item.id)) return item;
        if (item.activeBatchId !== batchId || item.legacyResolved) return item;
        if ([CHANGE_STATUS.ACKED, CHANGE_STATUS.DONE, CHANGE_STATUS.VERIFIED].includes(item.status)) return item;
        ackedCount += 1;
        return {
          ...item,
          status: CHANGE_STATUS.ACKED,
          handledBy: bound.agentId,
          updatedAt: now,
        };
      });

      if (batch.status === BATCH_STATUS.ACKED && ackedCount === 0) {
        idempotent = true;
        return current;
      }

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
    const existingReceipt = await readDeliveryReceipt({ projectDir: projectReal, profileDir, batchId }).catch(() => null);
    if (existingReceipt) {
      await saveDeliveryReceipt({
        projectDir: projectReal,
        profileDir,
        projectId,
        receipt: {
          ...existingReceipt,
          state: 'acked',
          updatedAt: now,
        },
      }).catch(() => {});
    }
  }

  const ackedBatch = (saved.data.batches ?? []).find(entry => entry.batchId === batchId);
  if (ackedBatch && ackedBatch.status !== BATCH_STATUS.DONE && (presenceHub || onPresence)) {
    const liveById = new Map((saved.data.items ?? []).map(item => [item.id, item]));
    const batchItems = (ackedBatch.frozenItems ?? []).map(fi => {
      const live = liveById.get(fi.id);
      return {
        ...fi,
        status: live?.status ?? CHANGE_STATUS.ACKED,
        legacyResolved: Boolean(live?.legacyResolved),
      };
    });
    const presenceInfo = {
      agentId: bound.agentId,
      name: bound.agentLabel || ackedBatch.agentLabel || bound.agentId,
      agentType: bound.agentType,
      batchId,
      items: batchItems,
    };
    try {
      if (presenceHub) applyBatchPresence(presenceHub, presenceInfo);
    } catch {}
    if (onPresence) await onPresence(presenceInfo);
  }

  return {
    ok: true,
    idempotent,
    projectId,
    batchId,
    agentId: bound.agentId,
    ackedCount,
    status: 'acked',
    items: attachSharedStyleGuidance(ackedBatch?.frozenItems),
  };
}

/**
 * MCP 工具：miyoo_report_changes
 * 逐项上报完成修改：最高仅可推进到 done（待验证），绝不可越权标为 verified；
 * 严格校对项目、受信任绑定 Agent、已接单批次号及逐项修订号，过期/旧版/已废止回执绝不覆盖新补评或新编辑。
 */
export async function agentReportChanges({
  projectDir,
  profileDir,
  agentId,
  trustedCaller = null,
  projectId: reqProjectId,
  batchId,
  results = [],
  now = new Date().toISOString(),
  presenceHub = null,
  onPresence = null,
} = {}) {
  if (typeof batchId !== 'string' || !batchId.trim()) {
    reject(422, 'PATCH_INVALID', 'miyoo_report_changes 必须提供 batchId');
  }
  if (!Array.isArray(results) || !results.length) {
    reject(422, 'PATCH_INVALID', 'miyoo_report_changes 必须提供非空 results 数组');
  }
  const { projectReal, projectId, changesFile, annotationsFile, canvasFile } = await assertSafeProjectDir(projectDir);
  const profile = await readSafeProfile({ projectReal, profileDir, projectId });
  const existingChanges = await readOptionalDoc(changesFile);
  const dynamicMatch = await findBatchMatch({ projectDir: projectReal, profileDir, batches: existingChanges?.data?.batches ?? [], trustedCaller, batchId });
  const bound = assertAuthorizedBoundAgent({
    profile,
    projectId,
    requestedProjectId: reqProjectId,
    agentId,
    trustedCaller,
    dynamicMatch,
  });

  const applied = [];
  const ignored = [];

  const savedReport = await retryAtomicChanges({
    changesFile,
    projectId,
    mutator: async current => {
      applied.length = 0;
      ignored.length = 0;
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
      if (batch.status === BATCH_STATUS.SUPERSEDED) {
        reject(409, 'BATCH_SUPERSEDED', `批次 ${batchId} 已被废止失效，拒绝接受旧批次回执`);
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
        if (Object.hasOwn(entry, 'status')) {
          reject(403, 'VERIFY_USER_ONLY', 'Agent 回执不得指定核验或自定义 status（verified 为人工验证专属）');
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
        if (item.legacyResolved || entry.revision < currentRev) {
          ignored.push({
            id: item.id,
            reason: 'stale_revision',
            currentRevision: currentRev,
            reportedRevision: entry.revision,
          });
          return item;
        }

        // 同一修订号也可能已由新批次认领，旧批或重复回报不能覆盖其结果。
        if (item.activeBatchId !== batchId) {
          ignored.push({ id: item.id, reason: 'stale_batch' });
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

  const pendingBatches = (savedReport.data.batches ?? []).filter(entry => (
    entry.agentId === bound.agentId
    && [BATCH_STATUS.NOTIFIED, BATCH_STATUS.SENDING, BATCH_STATUS.UNCONFIRMED].includes(entry.status)
  ));

  if (presenceHub || onPresence) {
    const reportedBatch = (savedReport.data.batches ?? []).find(entry => entry.batchId === batchId);
    if (reportedBatch) {
      const liveById = new Map((savedReport.data.items ?? []).map(item => [item.id, item]));
      const batchItems = (reportedBatch.frozenItems ?? []).map(fi => {
        const live = liveById.get(fi.id);
        return {
          ...fi,
          status: live?.status ?? (reportedBatch.status === BATCH_STATUS.DONE ? CHANGE_STATUS.DONE : CHANGE_STATUS.ACKED),
          legacyResolved: Boolean(live?.legacyResolved),
        };
      });
      const presenceInfo = {
        agentId: bound.agentId,
        name: bound.agentLabel || reportedBatch.agentLabel || bound.agentId,
        agentType: bound.agentType,
        batchId,
        items: batchItems,
      };
      try {
        if (presenceHub) applyBatchPresence(presenceHub, presenceInfo);
      } catch {}
      if (onPresence) await onPresence(presenceInfo);
    }
  }

  return {
    ok: applied.length > 0,
    projectId,
    batchId,
    agentId: bound.agentId,
    applied,
    ignored,
    nextStatus: applied.length > 0 ? CHANGE_STATUS.DONE : null,
    pendingBatchCount: pendingBatches.length,
    nextBatchIds: pendingBatches.map(entry => entry.batchId),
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

function isValidSameOriginReferer(referer, origin) {
  if (referer === undefined) return true;
  if (typeof referer !== 'string') return false;
  try {
    return new URL(referer).origin === origin;
  } catch {
    return false;
  }
}

function assertBrowserWriteAuthorized(request, origin, {
  forbidAgentHeader = false,
  verifyPageToken,
  requirePageToken = false,
} = {}) {
  if (request.headers.origin !== origin) {
    reject(403, 'ORIGIN_FORBIDDEN', 'Origin 不匹配');
  }
  const fetchSite = request.headers['sec-fetch-site'];
  if (fetchSite !== undefined && fetchSite !== 'same-origin') {
    reject(403, 'CROSS_SITE_FORBIDDEN', '禁止跨站调用修改单写入接口');
  }
  if (!isValidSameOriginReferer(request.headers.referer, origin)) {
    reject(403, 'ORIGIN_FORBIDDEN', 'Referer 来源不匹配');
  }
  if (forbidAgentHeader && (
    request.headers['x-miyoo-agent'] !== undefined
    || request.headers['x-miyoo-mcp'] !== undefined
  )) {
    reject(403, 'AGENT_HEADER_FORBIDDEN', 'Agent 身份头无权触发人工通知或核验操作');
  }
  const hasBrowserSignals = fetchSite !== undefined
    || request.headers['sec-fetch-mode'] !== undefined
    || request.headers.referer !== undefined;
  const pageToken = request.headers['x-miyoo-page-token'];
  if (typeof verifyPageToken === 'function' && (requirePageToken || hasBrowserSignals || pageToken !== undefined)) {
    if (typeof pageToken !== 'string' || !pageToken) {
      reject(403, 'PAGE_TOKEN_REQUIRED', '缺少可信画布页面令牌，请刷新主画布后重试');
    }
    if (!verifyPageToken(pageToken)) {
      reject(403, 'PAGE_TOKEN_INVALID', '可信画布页面令牌无效或已过期，请刷新主画布后重试');
    }
  }
}

/**
 * HTTP 修改单路由处理器。
 *
 * 本机信任边界声明：
 * - 浏览器端修改单写入、通知、重试、废止与验收操作绑定主画布 HTML 注入的一次性页面令牌（X-Miyoo-Page-Token），
 *   并校验 Origin / Referer / Sec-Fetch-Site，禁止代理子域与 Agent 请求头（x-miyoo-agent / x-miyoo-mcp）越权操作；
 * - 仍遵循本机同操作系统用户信任假设：同一 OS 用户下的本地进程可直接读写本机文件或模拟非浏览器 HTTP 头（不设远端鉴权）。
 */
export async function handleChangesRequest(request, {
  pathname,
  origin,
  projectDir,
  profileDir,
  hostAdapter,
  serverInstanceId = null,
  verifyPageToken,
  requirePageToken = false,
  onMutated,
  connectedAgents = [],
  presenceHub = null,
}) {
  try {
    if (pathname === '/api/changes' && request.method === 'GET') {
      const fetchSite = request.headers['sec-fetch-site'];
      if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
        reject(403, 'CROSS_SITE_FORBIDDEN', '禁止跨站读取修改单');
      }
      if (!isValidSameOriginReferer(request.headers.referer, origin)) {
        reject(403, 'ORIGIN_FORBIDDEN', 'Referer 来源不匹配');
      }
      const data = await loadChangeSheet({ projectDir, profileDir, serverInstanceId, connectedAgents });
      return { status: 200, body: data };
    }

    if (pathname === '/api/changes' && request.method === 'PATCH') {
      assertBrowserWriteAuthorized(request, origin, { verifyPageToken, requirePageToken });
      const expectedEtag = parseChangesIfMatch(request.headers['if-match']);
      const body = await readChangesJsonBody(request);
      const result = await mutateChangeSheetDrafts({ projectDir, profileDir, expectedEtag, body, connectedAgents });
      onMutated?.();
      return { status: 200, body: result };
    }

    if (pathname === '/api/changes/notify' && request.method === 'POST') {
      assertBrowserWriteAuthorized(request, origin, { forbidAgentHeader: true, verifyPageToken, requirePageToken });
      const body = await readChangesJsonBody(request);
      const result = await notifyChanges({ projectDir, profileDir, body, hostAdapter, serverInstanceId, connectedAgents, presenceHub });
      onMutated?.();
      return { status: result.statusCode, body: result };
    }

    if (pathname === '/api/changes/retry' && request.method === 'POST') {
      assertBrowserWriteAuthorized(request, origin, { forbidAgentHeader: true, verifyPageToken, requirePageToken });
      const body = await readChangesJsonBody(request);
      const result = await retryBatchDelivery({ projectDir, profileDir, body, hostAdapter, serverInstanceId, connectedAgents });
      onMutated?.();
      return { status: result.statusCode, body: result };
    }

    if (pathname === '/api/changes/supersede' && request.method === 'POST') {
      assertBrowserWriteAuthorized(request, origin, { forbidAgentHeader: true, verifyPageToken, requirePageToken });
      const expectedEtag = parseChangesIfMatch(request.headers['if-match']);
      const body = await readChangesJsonBody(request);
      const result = await supersedeUnconfirmedBatch({
        projectDir,
        profileDir,
        expectedEtag,
        body,
        hostAdapter,
        serverInstanceId,
        connectedAgents,
      });
      onMutated?.();
      return { status: result.statusCode, body: result };
    }

    if (pathname === '/api/changes/recall' && request.method === 'POST') {
      assertBrowserWriteAuthorized(request, origin, { forbidAgentHeader: true, verifyPageToken, requirePageToken });
      const expectedEtag = parseChangesIfMatch(request.headers['if-match']);
      const body = await readChangesJsonBody(request);
      const result = await recallChangeItems({
        projectDir,
        profileDir,
        expectedEtag,
        body,
        serverInstanceId,
        connectedAgents,
        presenceHub,
      });
      onMutated?.();
      return { status: result.statusCode, body: result };
    }

    if (pathname === '/api/changes/verify' && request.method === 'POST') {
      assertBrowserWriteAuthorized(request, origin, { forbidAgentHeader: true, verifyPageToken, requirePageToken });
      const expectedEtag = parseChangesIfMatch(request.headers['if-match']);
      const body = await readChangesJsonBody(request);
      const result = await verifyChangeItems({ projectDir, profileDir, expectedEtag, body, connectedAgents });
      onMutated?.();
      return { status: 200, body: result };
    }

    if (pathname === '/api/changes') {
      return { status: 405, headers: { Allow: 'GET, PATCH' }, body: { message: '请求方法不受支持' } };
    }
    if (['/api/changes/notify', '/api/changes/retry', '/api/changes/supersede', '/api/changes/recall', '/api/changes/verify'].includes(pathname)) {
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
          ...(error.payloadHash !== undefined && { payloadHash: error.payloadHash }),
          ...(error.items !== undefined && { items: error.items }),
          ...(error.diagnostics !== undefined && { diagnostics: error.diagnostics }),
        },
      };
    }
    if (error instanceof StoreError && error.code === 'ETAG_CONFLICT') {
      const latest = await loadChangeSheet({ projectDir, profileDir, connectedAgents }).catch(() => null);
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
