// @ts-check
import path from 'node:path';
import { isValidProjectUuid } from '@miyoo/schema';
import { BATCH_STATUS } from './changes-sync.mjs';
import { resolveHostAdapter } from '../agents-host/host-wakeup.mjs';
import { isBuiltinExampleProject, syncRecentProjectUuid } from '../kernel/control.mjs';
import { migrateLegacyReviewMedia } from '../kernel/review-media-migrate.mjs';
import { acquireProjectDocsLock } from '../storage/mutation-coordinator.mjs';
import { isPlainObject as isObject } from '../kernel/runtime-utils.mjs';
import { patch } from '../storage/schema-backup.mjs';

/**
 * 读取 `canvas.json` 顶层的稳定项目标识 `projectUuid`（缺失或无效返回 null）。
 * @param {string} canvasFile
 * @param {(file: string) => Promise<{ data?: Record<string, unknown>, etag?: string } | null>} readOptionalDoc
 * @returns {Promise<string | null>}
 */
export async function readCanvasProjectUuidFromFile(canvasFile, readOptionalDoc) {
  try {
    const res = await readOptionalDoc(canvasFile);
    const uuid = res?.data?.projectUuid;
    return isValidProjectUuid(uuid) ? uuid.trim().toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * 若 `canvas.json` 存在但缺少稳定 `projectUuid`，经 `@miyoo/schema` 统一写盘入口持锁补齐并返回之。
 * @param {{
 *   projectReal: string,
 *   canvasFile: string,
 *   profileDir?: string | null,
 *   miyooHomeDir?: string | null,
 *   readOptionalDoc: (file: string) => Promise<{ data?: Record<string, unknown>, etag?: string } | null>,
 *   withInternalWrite?: ((docs: string[], fn: () => Promise<unknown>) => Promise<unknown>) | null,
 * }} opts
 * @returns {Promise<string | null>}
 */
export async function ensureCanvasProjectUuidOnDisk({
  projectReal, canvasFile, profileDir = null, miyooHomeDir = null, readOptionalDoc, withInternalWrite = null,
}) {
  const existingUuid = await readCanvasProjectUuidFromFile(canvasFile, readOptionalDoc);
  if (existingUuid) return existingUuid;
  let newlyBackfilledUuid = null;
  const resolvedUuid = await /** @type {Promise<string | null>} */ (acquireProjectDocsLock(projectReal, ['canvas'], async () => {
    const exec = async () => {
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const current = await readOptionalDoc(canvasFile);
        if (!current?.data) return null;
        if (isValidProjectUuid(current.data.projectUuid)) {
          return current.data.projectUuid.trim().toLowerCase();
        }
        try {
          const saved = await patch(canvasFile, () => {}, { expectedEtag: current.etag ?? null, ensureProjectUuid: true });
          const nextUuid = /** @type {Record<string, unknown>} */ (saved?.data)?.projectUuid;
          if (isValidProjectUuid(nextUuid)) {
            newlyBackfilledUuid = nextUuid.trim().toLowerCase();
            return newlyBackfilledUuid;
          }
          return null;
        } catch (error) {
          if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'ETAG_CONFLICT' && attempt < 5) continue;
          throw error;
        }
      }
      return null;
    };
    return typeof withInternalWrite === 'function' ? withInternalWrite(['canvas'], exec) : exec();
  }));
  if (newlyBackfilledUuid) {
    try {
      await migrateLegacyReviewMedia(path.dirname(canvasFile), {
        projectUuid: newlyBackfilledUuid,
        profileDir,
        homeDir: miyooHomeDir,
      });
    } catch {
      // 迁移失败不阻断补齐主流程，读取侧仍有回退作用域兜底
    }
    try {
      await syncRecentProjectUuid({
        projectDir: projectReal,
        projectUuid: newlyBackfilledUuid,
        miyooHomeDir: miyooHomeDir ?? undefined,
      });
    } catch {
      // 登记表同步失败不阻断补齐主流程
    }
  }
  return resolvedUuid;
}

/**
 * 校验 `changes.json` 归属：
 * - 若双方均含合法 `projectUuid` 且不等：当 `doc.projectId === projectId`（同目录双机各自首写再 git pull）时允许平滑对齐为 `canvas.json` 的 UUID；
 * - 仅当 `projectUuid` 与 `projectId` 均不匹配时才硬抛 `403 PROJECT_MISMATCH`；
 * - 存量无 `projectUuid` 的旧文档允许平滑迁移。
 * @param {Record<string, unknown> | null | undefined} doc
 * @param {{ projectId?: string | null, projectUuid?: string | null, reject: (status: number, code: string, message: string) => never }} opts
 */
export function assertChangesDocOwnership(doc, { projectId = null, projectUuid = null, reject }) {
  if (!doc || typeof doc !== 'object') return;
  const docUuid = isValidProjectUuid(doc.projectUuid) ? doc.projectUuid.trim().toLowerCase() : null;
  const targetUuid = isValidProjectUuid(projectUuid) ? projectUuid.trim().toLowerCase() : null;
  if (docUuid && targetUuid && docUuid !== targetUuid) {
    const sameProjectPath = Boolean(projectId && doc.projectId === projectId);
    if (!sameProjectPath) {
      reject(403, 'PROJECT_MISMATCH', 'changes.json 的 projectUuid 与当前项目不一致');
    }
  }
}

/**
 * 平滑对齐 `changes.json` 的 `projectUuid` 与当前工作区 `projectId`（含 `items[].projectId`）。
 * @template {Record<string, unknown>} T
 * @param {T} doc
 * @param {{ projectId: string, projectUuid?: string | null }} opts
 * @returns {T}
 */
export function normalizeChangesDocOwnership(doc, { projectId, projectUuid = null }) {
  if (!doc || typeof doc !== 'object') return doc;
  const targetUuid = isValidProjectUuid(projectUuid)
    ? projectUuid.trim().toLowerCase()
    : (isValidProjectUuid(doc.projectUuid) ? doc.projectUuid.trim().toLowerCase() : null);
  let changed = doc.projectId !== projectId || Boolean(targetUuid && doc.projectUuid !== targetUuid);
  const items = Array.isArray(doc.items) ? doc.items : null;
  let nextItems = items;
  if (items && items.some(item => item && typeof item === 'object' && /** @type {{ projectId?: unknown }} */ (item).projectId !== projectId)) {
    changed = true;
    nextItems = items.map(item => (
      item && typeof item === 'object' && /** @type {{ projectId?: unknown }} */ (item).projectId !== projectId
        ? { ...item, projectId }
        : item
    ));
  }
  const batches = Array.isArray(doc.batches) ? doc.batches : null;
  let nextBatches = batches;
  if (batches && batches.some(b => b && typeof b === 'object' && /** @type {{ projectId?: unknown }} */ (b).projectId !== projectId)) {
    changed = true;
    nextBatches = batches.map(b => (
      b && typeof b === 'object' && /** @type {{ projectId?: unknown }} */ (b).projectId !== projectId
        ? { ...b, projectId }
        : b
    ));
  }
  if (!changed) return doc;
  return /** @type {T} */ ({
    ...doc,
    projectId,
    ...(targetUuid ? { projectUuid: targetUuid } : {}),
    ...(nextItems ? { items: nextItems } : {}),
    ...(nextBatches ? { batches: nextBatches } : {}),
  });
}

/**
 * 加载修改单时按需平滑迁移存量 `slug-hash8` 文档，补齐 `projectUuid` 与当前 `projectId`。
 * @param {{
 *   changesRes: { data?: Record<string, unknown>, etag?: string } | null,
 *   changesFile: string,
 *   canvasFile: string,
 *   projectReal: string,
 *   projectId: string,
 *   projectUuid: string | null,
 *   profileDir?: string | null,
 *   miyooHomeDir?: string | null,
 *   readOptionalDoc: (file: string) => Promise<{ data?: Record<string, unknown>, etag?: string } | null>,
 *   retryAtomicChanges: (opts: { changesFile: string, projectId: string, projectUuid?: string | null, mutator: (doc: Record<string, unknown>) => unknown, withInternalWrite?: ((docs: string[], fn: () => Promise<unknown>) => Promise<unknown>) | null }) => Promise<{ data?: Record<string, unknown>, etag?: string | null }>,
 *   reject: (status: number, code: string, message: string) => never,
 *   withInternalWrite?: ((docs: string[], fn: () => Promise<unknown>) => Promise<unknown>) | null,
 * }} opts
 */
export async function migrateChangesOwnershipOnLoad({
  changesRes, changesFile, canvasFile, projectReal, projectId, projectUuid,
  profileDir = null, miyooHomeDir = null,
  readOptionalDoc, retryAtomicChanges, reject, withInternalWrite = null,
}) {
  if (!changesRes?.data) {
    if (!projectUuid && !(await isBuiltinExampleProject(projectReal))) {
      const ensuredUuid = await ensureCanvasProjectUuidOnDisk({
        projectReal, canvasFile, profileDir, miyooHomeDir, readOptionalDoc, withInternalWrite,
      });
      return { changesRes, projectUuid: ensuredUuid };
    }
    return { changesRes, projectUuid };
  }
  assertChangesDocOwnership(changesRes.data, { projectId, projectUuid, reject });
  const projectIdDrifted = changesRes.data.projectId !== projectId;
  const uuidNeedsSync = Boolean(projectUuid && changesRes.data.projectUuid !== projectUuid);
  const missingProjectUuid = !projectUuid;
  if (!projectIdDrifted && !uuidNeedsSync && !missingProjectUuid) return { changesRes, projectUuid };
  const ensuredUuid = projectUuid ?? await ensureCanvasProjectUuidOnDisk({
    projectReal, canvasFile, profileDir, miyooHomeDir, readOptionalDoc, withInternalWrite,
  });
  assertChangesDocOwnership(changesRes.data, { projectId, projectUuid: ensuredUuid, reject });
  const preview = normalizeChangesDocOwnership(changesRes.data, { projectId, projectUuid: ensuredUuid });
  if (preview === changesRes.data) return { changesRes, projectUuid: ensuredUuid };
  const saved = await retryAtomicChanges({
    changesFile, projectId, projectUuid: ensuredUuid, withInternalWrite,
    mutator: (/** @type {Record<string, unknown>} */ current) => normalizeChangesDocOwnership(current, { projectId, projectUuid: ensuredUuid }),
  });
  return { changesRes: saved, projectUuid: ensuredUuid };
}

/** @param {string} changesFile */
export const canvasFileForChanges = changesFile => path.join(path.dirname(changesFile), 'canvas.json');

/** @type {Set<string>} */
const VALID_OWNER_BATCH_STATUSES = new Set([BATCH_STATUS.NOTIFIED, BATCH_STATUS.ACKED, BATCH_STATUS.DONE]);

/** @param {{ doc?: Record<string, unknown>, deliveries?: Record<string, unknown>, hostAdapter?: unknown }} [opts] */
export function derivePersistedBoardOwners({ doc, deliveries = {}, hostAdapter = null } = {}) {
  const adapter = resolveHostAdapter(/** @type {Parameters<typeof resolveHostAdapter>[0]} */ (hostAdapter));
  const batches = Array.isArray(doc?.batches) ? doc.batches : [];
  /** @type {Map<string, { agentId: string, extraFields: Record<string, unknown> | null, agentLabel: string, batchId: string, status: string, updatedAt: string | null, timestampMs: number, index: number }>} */
  const bestByTarget = new Map();

  for (let index = 0; index < batches.length; index += 1) {
    const batch = /** @type {Record<string, unknown> | null} */ (batches[index]);
    if (!batch || typeof batch !== 'object' || !VALID_OWNER_BATCH_STATUSES.has(String(batch.status))) continue;
    const batchId = typeof batch.batchId === 'string' ? batch.batchId : '';
    const receipt = isObject(deliveries) ? deliveries[batchId] : null;
    const ownerIdentity = adapter.deriveOwnerIdentity({ batch, receipt });
    const agentId = typeof ownerIdentity?.agentId === 'string' ? ownerIdentity.agentId : null;
    if (!agentId) continue;

    const updatedAt = /** @type {string | null} */ (batch.reportedAt || batch.ackedAt || batch.updatedAt || batch.frozenAt || null);
    const timestampMs = updatedAt ? (Date.parse(updatedAt) || 0) : 0;
    /** @type {Set<string>} */
    const targets = new Set();
    if (Array.isArray(batch.sceneIds)) {
      for (const id of batch.sceneIds) {
        if (typeof id === 'string' && id) targets.add(id);
      }
    }
    const frozenItems = Array.isArray(batch.frozenItems) ? batch.frozenItems : [];
    for (const fi of frozenItems) {
      const item = /** @type {Record<string, unknown> | null} */ (fi);
      if (typeof item?.boardId === 'string' && item.boardId) targets.add(item.boardId);
      if (typeof item?.sceneId === 'string' && item.sceneId) targets.add(item.sceneId);
    }

    for (const targetId of targets) {
      const prev = bestByTarget.get(targetId);
      if (!prev || timestampMs > prev.timestampMs || (timestampMs === prev.timestampMs && index > prev.index)) {
        bestByTarget.set(targetId, {
          agentId,
          extraFields: /** @type {Record<string, unknown> | null} */ (ownerIdentity?.extraFields ?? null),
          agentLabel: typeof batch.agentLabel === 'string' && batch.agentLabel ? batch.agentLabel : agentId,
          batchId,
          status: String(batch.status),
          updatedAt,
          timestampMs,
          index,
        });
      }
    }
  }

  /** @type {Record<string, Record<string, unknown>>} */
  const owners = {};
  for (const [targetId, entry] of bestByTarget.entries()) {
    owners[targetId] = {
      agentId: entry.agentId, ...(entry.extraFields ?? {}), agentLabel: entry.agentLabel,
      batchId: entry.batchId, status: entry.status, updatedAt: entry.updatedAt,
    };
  }
  return owners;
}
