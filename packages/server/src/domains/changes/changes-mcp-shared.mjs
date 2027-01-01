// @ts-check
import { randomUUID } from 'node:crypto';
import { formatErrorMessage } from '@miyoo/schema/errors';
import {
  DELEGABLE_CLAIM_STATUSES,
  selectBatchMatchCandidates,
  tryMatchDelegatedBatch,
} from './changes-delegation.mjs';
import { BATCH_STATUS } from './changes-sync.mjs';
import { readDeliveryReceipt, resolveHostAdapter } from '../agents-host/host-wakeup.mjs';
import { redactHeadersAndSecrets } from '../security-public/public-proxy-policy.mjs';

/**
 * @param {string} scope
 * @param {unknown} error
 */
export function logMcpChangesError(scope, error) {
  console.warn(`[miyoo-changes-mcp] ${scope}: ${redactHeadersAndSecrets(formatErrorMessage(error))}`);
}

/** @param {any} batchId */
export function allocateFallbackTurnId(batchId) {
  return `turn_${String(batchId || 'batch').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40)}_${randomUUID().slice(0, 6)}`;
}

/**
 * @param {any[]} [frozenItems]
 * @param {string} [createdAt]
 */
export function buildUserMessagesFromFrozenItems(frozenItems = [], createdAt = new Date().toISOString()) {
  const list = Array.isArray(frozenItems) ? frozenItems : [];
  /** @type {string[]} */
  const lines = [];
  for (const fi of list) {
    if (!fi || typeof fi !== 'object') continue;
    const text = String(fi.text || fi.note || fi.comment || fi.label || fi.selector || fi.id || '').trim();
    if (!text) continue;
    lines.push(fi.sceneId ? `[${fi.sceneId}] ${text}` : text);
  }
  if (!lines.length) return [];
  return [{
    index: 0,
    id: null,
    role: 'user',
    kind: 'message',
    text: lines.join('\n').slice(0, 4000),
    ts: createdAt,
  }];
}

/** @param {any[]} [results] */
export function summarizeMcpResults(results = []) {
  /** @type {string[]} */
  const summaries = [];
  for (const entry of results) {
    const text = typeof entry?.summary === 'string' ? entry.summary.trim() : '';
    if (text) summaries.push(text);
  }
  if (!summaries.length) return '已完成修改，待你验收';
  return summaries.join('\n');
}

/**
 * 基于受信任的启动上下文与宿主适配器创建修改单批次匹配与身份核验辅助
 * @param {{ assertProjectMatches: any, reject: any }} deps
 */
export function createChangesMcpAuthHelpers({ assertProjectMatches, reject }) {
  /**
   * @param {{
   *   projectDir: string,
   *   profileDir?: any,
   *   batches: any[],
   *   trustedCaller: any,
   *   batchId?: string | null,
   *   hostAdapter?: any,
   *   allowDoneExecutor?: boolean,
   * }} opts
   */
  async function findBatchMatch({
    projectDir,
    profileDir,
    batches,
    trustedCaller,
    batchId = null,
    hostAdapter = null,
    allowDoneExecutor = false,
  }) {
    const adapter = resolveHostAdapter(hostAdapter);
    if (!Array.isArray(batches) || !batches.length) return null;

    const explicitBatchId = typeof batchId === 'string' && batchId.trim() ? batchId.trim() : null;
    const candidates = selectBatchMatchCandidates(batches, explicitBatchId);

    for (const batch of candidates) {
      if (!adapter.canMatchBatchCandidate({ batch, trustedCaller, batchId: explicitBatchId })) continue;
      const receipt = await readDeliveryReceipt({ projectDir, profileDir, batchId: batch.batchId }).catch(error => {
        logMcpChangesError('findBatchMatch-readReceipt', error);
        return null;
      });
      const directMatched = adapter.matchBatchIdentity({ batch, receipt, trustedCaller, delegatedAllowed: false });
      if (directMatched) return directMatched;

      const delegatedMatched = await tryMatchDelegatedBatch({
        batch,
        receipt,
        trustedCaller,
        explicitBatchId,
        projectDir,
        rawHostAdapter: hostAdapter,
        adapter,
        delegableStatuses: DELEGABLE_CLAIM_STATUSES,
        doneStatus: BATCH_STATUS.DONE,
        allowDoneExecutor,
        onError: logMcpChangesError,
      });
      if (delegatedMatched) return delegatedMatched;
    }
    return null;
  }

  /**
   * @param {{
   *   profile: any,
   *   projectId: string,
   *   requestedProjectId?: any,
   *   agentId?: any,
   *   trustedCaller: any,
   *   dynamicMatch?: any,
   *   hostAdapter?: any,
   * }} opts
   */
  function assertAuthorizedBoundAgent({
    profile,
    projectId,
    requestedProjectId,
    agentId,
    trustedCaller,
    dynamicMatch = null,
    hostAdapter = null,
  }) {
    assertProjectMatches(requestedProjectId, projectId);
    const adapter = resolveHostAdapter(hostAdapter);
    const auth = adapter.authorizeCaller({ profile, projectId, agentId, trustedCaller, dynamicMatch });
    if (!auth?.ok) {
      reject(auth?.status ?? 403, auth?.code ?? 'AGENT_UNBOUND', auth?.message ?? 'Agent 身份校验失败');
    }
    return auth.agent;
  }

  return { findBatchMatch, assertAuthorizedBoundAgent };
}
