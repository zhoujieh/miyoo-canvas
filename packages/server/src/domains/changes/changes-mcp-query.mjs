// @ts-check
import { BATCH_STATUS } from './changes-sync.mjs';
import { createDefaultHostAdapter, markDeliveryBatchesRead } from '../agents-host/host-wakeup.mjs';

const READABLE_BATCH_STATUSES = new Set([
  BATCH_STATUS.SENDING,
  BATCH_STATUS.NOTIFIED,
  BATCH_STATUS.ACKED,
  BATCH_STATUS.UNCONFIRMED,
  BATCH_STATUS.DONE,
]);

const ACTIVE_BATCH_STATUSES = new Set([
  BATCH_STATUS.SENDING,
  BATCH_STATUS.NOTIFIED,
  BATCH_STATUS.ACKED,
  BATCH_STATUS.UNCONFIRMED,
]);

/**
 * @param {any} batch
 * @param {(items: any) => any} attachSharedStyleGuidance
 */
function formatFrozenBatchView(batch, attachSharedStyleGuidance) {
  return {
    batchId: batch.batchId,
    status: batch.status,
    serviceId: batch.serviceId ?? null,
    sceneIds: batch.sceneIds ?? [],
    frozenAt: batch.frozenAt,
    payloadHash: batch.payloadHash,
    items: attachSharedStyleGuidance(batch.frozenItems),
  };
}

/**
 * @param {{
 *   batches: any[],
 *   projectId: string,
 *   projectReal: string,
 *   profileDir: any,
 *   now: string,
 *   readBatchKey: (projectId: string, batchId: string) => string,
 *   readBatchTimestamps: Map<string, string>,
 * }} opts
 */
async function recordNotifiedBatchesRead({
  batches,
  projectId,
  projectReal,
  profileDir,
  now,
  readBatchKey,
  readBatchTimestamps,
}) {
  const notified = (batches ?? []).filter((/** @type {any} */ entry) => entry && entry.status === BATCH_STATUS.NOTIFIED);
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
      batches: /** @type {any} */ (notified),
      readAt: now,
    });
  }
}

/**
 * 创建 `miyoo_get_changes` 处理器：仅允许绑定 Agent 读取已授权并开始投递的冻结批次快照
 * @param {Record<string, any>} deps
 * @param {{ findBatchMatch: any, assertAuthorizedBoundAgent: any }} auth
 */
export function createAgentGetChanges(deps, auth) {
  const {
    reject,
    assertSafeProjectDir,
    readSafeProfile,
    readOptionalDoc,
    emptyChangesDoc,
    attachSharedStyleGuidance,
    readBatchTimestamps,
    readBatchKey,
  } = deps;
  const { findBatchMatch, assertAuthorizedBoundAgent } = auth;

  /** @param {Record<string, any>} [opts] */
  return async function agentGetChanges({
    projectDir,
    profileDir,
    agentId,
    trustedCaller = null,
    projectId: reqProjectId,
    batchId,
    hostAdapter = createDefaultHostAdapter(),
    now = new Date().toISOString(),
  } = {}) {
    const { projectReal, projectId, projectUuid, changesFile } = await assertSafeProjectDir(projectDir);
    const profile = await readSafeProfile({ projectReal, profileDir, projectId });
    const changesRes = await readOptionalDoc(changesFile);
    const doc = changesRes?.data ?? emptyChangesDoc(projectId, projectUuid);
    const dynamicMatch = await findBatchMatch({
      projectDir: projectReal,
      profileDir,
      batches: doc.batches ?? [],
      trustedCaller,
      batchId,
      hostAdapter,
      allowDoneExecutor: true,
    });
    const bound = assertAuthorizedBoundAgent({
      profile,
      projectId,
      requestedProjectId: reqProjectId,
      agentId,
      trustedCaller,
      dynamicMatch,
      hostAdapter,
    });
    if (
      doc.projectUuid
      && projectUuid
      && String(doc.projectUuid).toLowerCase() !== String(projectUuid).toLowerCase()
      && doc.projectId !== projectId
    ) {
      reject(403, 'PROJECT_MISMATCH', '修改单 projectUuid 与当前工作区不一致');
    }

    if (batchId !== undefined) {
      const batch = (doc.batches ?? []).find((/** @type {any} */ entry) => entry.batchId === batchId);
      if (!batch) {
        reject(404, 'BATCH_NOT_FOUND', `找不到冻结批次 ${batchId}（请确认已点击「通知 Agent 修改」）`);
      }
      if (batch.agentId !== bound.agentId) {
        reject(403, 'AGENT_MISMATCH', `批次 ${batchId} 归属其他已绑定 Agent，拒绝跨目标读取`);
      }
      if (batch.status === BATCH_STATUS.SUPERSEDED) {
        reject(409, 'BATCH_SUPERSEDED', `批次 ${batchId} 已被废止失效，请改取最新活动批次`);
      }
      if (!READABLE_BATCH_STATUSES.has(batch.status)) {
        reject(409, 'BATCH_NOT_DISPATCHED', `批次 ${batchId} 状态为 ${batch.status}，未开始投递或已取消`);
      }
      await recordNotifiedBatchesRead({
        batches: [batch],
        projectId,
        projectReal,
        profileDir,
        now,
        readBatchKey,
        readBatchTimestamps,
      });
      return {
        projectId,
        agentId: bound.agentId,
        batch: formatFrozenBatchView(batch, attachSharedStyleGuidance),
      };
    }

    const matchingBatches = (doc.batches ?? []).filter(
      (/** @type {any} */ batch) => batch.agentId === bound.agentId && ACTIVE_BATCH_STATUSES.has(batch.status),
    );
    await recordNotifiedBatchesRead({
      batches: matchingBatches,
      projectId,
      projectReal,
      profileDir,
      now,
      readBatchKey,
      readBatchTimestamps,
    });
    return {
      projectId,
      agentId: bound.agentId,
      batches: matchingBatches.map((/** @type {any} */ batch) => formatFrozenBatchView(batch, attachSharedStyleGuidance)),
    };
  };
}
