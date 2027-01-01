// @ts-check
import { BATCH_STATUS } from './changes-sync.mjs';
import { saveDeliveryReceipt } from '../agents-host/host-wakeup.mjs';
import { normalizeOrcaSessionId } from '../agents-host/orca-workspace.mjs';

export const DELEGABLE_CLAIM_STATUSES = new Set([
  BATCH_STATUS.SENDING,
  BATCH_STATUS.NOTIFIED,
  BATCH_STATUS.UNCONFIRMED,
  BATCH_STATUS.ACKED,
]);

/** @param {any} dynamicMatch @param {any} trustedCaller */
export function resolveDelegatedExecutorSid(dynamicMatch, trustedCaller) {
  return dynamicMatch?.delegated === true && typeof trustedCaller?.sessionId === 'string' && trustedCaller.sessionId.trim()
    ? trustedCaller.sessionId.trim()
    : null;
}

/**
 * 校验受托批次在原子写入阶段仍未被其他 Worker 会话锁定。
 * @param {{ batch: any, delegatedExecutorSid: string | null, batchId: string, actionLabel: string, reject: any }} opts
 */
export function assertDelegatedExecutorUncontested({ batch, delegatedExecutorSid, batchId, actionLabel, reject }) {
  if (!delegatedExecutorSid) return;
  const existingExecNorm = normalizeOrcaSessionId(batch?.executorSessionId);
  const callerExecNorm = normalizeOrcaSessionId(delegatedExecutorSid);
  if (existingExecNorm && existingExecNorm !== callerExecNorm) {
    reject(403, 'AGENT_MISMATCH', `批次 ${batchId} 已被其他 Worker 会话锁定，拒绝越权${actionLabel}`);
  }
}

/** @param {any} opts */
export async function persistReceiptExecutorUpdate({ projectReal, profileDir, projectId, existingReceipt, trustedCaller, turnId, forceSave, nextState, now, scope, onError = null }) {
  if (!existingReceipt) return;
  const executorSid = typeof trustedCaller?.sessionId === 'string' && trustedCaller.sessionId.trim() ? trustedCaller.sessionId.trim() : null;
  const extraExecutor = executorSid && executorSid !== existingReceipt.sessionId && existingReceipt.executorSessionId !== executorSid
    ? { executorSessionId: executorSid }
    : null;
  if (!forceSave && !extraExecutor) return;
  await saveDeliveryReceipt({
    projectDir: projectReal,
    profileDir,
    projectId,
    receipt: { ...existingReceipt, turnId: turnId ?? existingReceipt.turnId ?? null, ...(extraExecutor ?? {}), ...(nextState ? { state: nextState } : {}), updatedAt: now },
  }).catch(error => onError?.(scope, error));
}

const PROJECT_SESSION_VERIFY_TTL_MS = 3000;
const defaultProjectSessionCacheKey = Object.freeze({});
/** @type {WeakMap<object, Map<string, { expiresAt: number, sessionIds: Set<string> }>>} */
const projectSessionVerifyCache = new WeakMap();

/**
 * 核实受信任的 `trustedSessionId` 确实属于当前项目工作区（含子 worktree）下的本机真实 Orca 会话；
 * 调用失败、异常或未提供 `listProjectSessions` 时一律拒绝不放宽。
 * @param {{ rawHostAdapter: any, adapter: any, projectDir: string, trustedSessionId: string, onError?: ((scope: string, error: unknown) => void) | null }} opts
 */
export async function verifyTrustedProjectSession({ rawHostAdapter, adapter, projectDir, trustedSessionId, onError = null }) {
  const normalizedCaller = normalizeOrcaSessionId(trustedSessionId);
  if (!normalizedCaller || !projectDir || typeof adapter?.listProjectSessions !== 'function') return false;
  const cacheObj = (rawHostAdapter && typeof rawHostAdapter === 'object') ? rawHostAdapter : defaultProjectSessionCacheKey;
  let perProject = projectSessionVerifyCache.get(cacheObj);
  const nowMs = Date.now();
  const cached = perProject?.get(projectDir);
  if (cached && cached.expiresAt > nowMs) {
    return cached.sessionIds.has(normalizedCaller);
  }
  let res = null;
  try {
    res = await adapter.listProjectSessions({ projectDir, includeSubdirs: true, includeTerminals: false, force: false });
  } catch (error) {
    onError?.('verifyTrustedProjectSession', error);
    return false;
  }
  if (!res || res.ok !== true || !Array.isArray(res.sessions)) return false;
  /** @type {Set<string>} */
  const sessionIds = new Set();
  for (const s of res.sessions) {
    const sid = normalizeOrcaSessionId(s?.sessionId ?? s?.orcaSessionId ?? s?.id);
    if (sid) sessionIds.add(sid);
  }
  if (!perProject) {
    perProject = new Map();
    projectSessionVerifyCache.set(cacheObj, perProject);
  }
  perProject.set(projectDir, { expiresAt: nowMs + PROJECT_SESSION_VERIFY_TTL_MS, sessionIds });
  return sessionIds.has(normalizedCaller);
}

/**
 * 校验受托认领的 5 条安全前提，全部满足才放行 `matchBatchIdentity(..., { delegatedAllowed: true })`。
 * @param {{
 *   batch: any,
 *   receipt: any,
 *   trustedCaller: any,
 *   explicitBatchId: string | null,
 *   projectDir: string,
 *   rawHostAdapter: any,
 *   adapter: any,
 *   delegableStatuses: Set<string>,
 *   doneStatus: string,
 *   allowDoneExecutor?: boolean,
 *   onError?: ((scope: string, error: unknown) => void) | null,
 * }} opts
 */
export async function tryMatchDelegatedBatch({
  batch,
  receipt,
  trustedCaller,
  explicitBatchId,
  projectDir,
  rawHostAdapter,
  adapter,
  delegableStatuses,
  doneStatus,
  allowDoneExecutor = false,
  onError = null,
}) {
  const trustedSessionId = typeof trustedCaller?.sessionId === 'string' && trustedCaller.sessionId.trim()
    ? trustedCaller.sessionId.trim()
    : null;
  if (!explicitBatchId || !trustedSessionId) return null;
  if (typeof batch?.agentId !== 'string' || !batch.agentId.startsWith('bot:')) return null;
  const normalizedCaller = normalizeOrcaSessionId(trustedSessionId);
  const batchExecNorm = normalizeOrcaSessionId(batch.executorSessionId);
  const receiptExecNorm = normalizeOrcaSessionId(receipt?.executorSessionId);
  const isSameExistingExecutor = Boolean(normalizedCaller && (batchExecNorm === normalizedCaller || receiptExecNorm === normalizedCaller));
  const statusAllowed = delegableStatuses.has(batch.status)
    || (allowDoneExecutor && batch.status === doneStatus && isSameExistingExecutor);
  if (!statusAllowed) return null;
  if (batchExecNorm && batchExecNorm !== normalizedCaller) return null;
  if (receiptExecNorm && receiptExecNorm !== normalizedCaller) return null;

  const verified = await verifyTrustedProjectSession({ rawHostAdapter, adapter, projectDir, trustedSessionId, onError });
  if (!verified) return null;
  return adapter.matchBatchIdentity({ batch, receipt, trustedCaller, delegatedAllowed: true });
}

/** @param {any[]} batches @param {string | null} explicitBatchId */
export function selectBatchMatchCandidates(batches, explicitBatchId) {
  if (explicitBatchId) return batches.filter(batch => batch?.batchId === explicitBatchId);
  return [
    ...batches.filter(batch => batch?.agentId && DELEGABLE_CLAIM_STATUSES.has(batch.status)).reverse(),
    ...batches.filter(batch => batch?.agentId && !DELEGABLE_CLAIM_STATUSES.has(batch.status)).reverse(),
  ];
}
