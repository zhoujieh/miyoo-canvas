// @ts-check
import { randomUUID } from 'node:crypto';
import { disposeQuietly, formatErrorMessage } from '@miyoo/schema/errors';
import { recordSessionTurn } from './agent-sessions.mjs';
import { syncAggregatedBatchPresence } from './presence-batch.mjs';
import { redactHeadersAndSecrets } from './public-proxy-policy.mjs';
import { releaseQueuedBatchesForAgent } from './changes-recovery.mjs';
import { readThreadTurn, saveThreadTurn } from './thread-store.mjs';
import {
  assertDelegatedExecutorUncontested,
  DELEGABLE_CLAIM_STATUSES,
  persistReceiptExecutorUpdate,
  resolveDelegatedExecutorSid,
  selectBatchMatchCandidates,
  tryMatchDelegatedBatch,
} from './changes-delegation.mjs';
import { normalizeOrcaSessionId } from './orca-workspace.mjs';
import { isPlainObject as isObject } from './runtime-utils.mjs';
import { resolveAutoBatchIdForAck, resolveAutoBatchIdForReport } from './wakeup-message.mjs';
import {
  createDefaultHostAdapter,
  markDeliveryBatchesRead,
  readDeliveryReceipt,
  resolveHostAdapter,
} from './host-wakeup.mjs';
import {
  BATCH_STATUS,
  CHANGE_STATUS,
  syncCommentResolutions,
  syncDocumentWithAnnotations,
} from './changes-sync.mjs';

function logMcpChangesError(/** @type {string} */ scope, /** @type {unknown} */ error) {
  console.warn(`[miyoo-changes-mcp] ${scope}: ${redactHeadersAndSecrets(formatErrorMessage(error))}`);
}

function allocateFallbackTurnId(/** @type {any} */ batchId) {
  return `turn_${String(batchId || 'batch').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40)}_${randomUUID().slice(0, 6)}`;
}

function buildUserMessagesFromFrozenItems(/** @type {any[]} */ frozenItems = [], createdAt = new Date().toISOString()) {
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

function summarizeMcpResults(/** @type {any[]} */ results = []) {
  /** @type {string[]} */
  const summaries = [];
  for (const entry of results) {
    const text = typeof entry?.summary === 'string' ? entry.summary.trim() : '';
    if (text) summaries.push(text);
  }
  if (!summaries.length) return '已完成修改，待你验收';
  return summaries.join('\n');
}

export function createChangesMcpHandlers(/** @type {any} */ deps) {
  const {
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
    acquireProjectDocsLock = async (/** @type {any} */ _p, /** @type {any} */ _d, /** @type {any} */ fn) => fn(),
    runWithChangesWriteContext = async (/** @type {any} */ _c, /** @type {any} */ fn) => fn(),
  } = deps;

  /**
   * 基于受信任的启动上下文与宿主适配器校验调用方身份与本机绑定一致；
   * 绝不信任仅由工具参数自报的 agentId。
   */
  /** @param {{ projectDir: string, profileDir?: any, batches: any[], trustedCaller: any, batchId?: string | null, hostAdapter?: any, allowDoneExecutor?: boolean }} opts */
  async function findBatchMatch({ projectDir, profileDir, batches, trustedCaller, batchId = null, hostAdapter = null, allowDoneExecutor = false }) {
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

  /** @param {{ profile: any, projectId: string, requestedProjectId?: any, agentId?: any, trustedCaller: any, dynamicMatch?: any, hostAdapter?: any }} opts */
  function assertAuthorizedBoundAgent({ profile, projectId, requestedProjectId, agentId, trustedCaller, dynamicMatch = null, hostAdapter = null }) {
    assertProjectMatches(requestedProjectId, projectId);
    const adapter = resolveHostAdapter(hostAdapter);
    const auth = adapter.authorizeCaller({ profile, projectId, agentId, trustedCaller, dynamicMatch });
    if (!auth?.ok) {
      reject(auth?.status ?? 403, auth?.code ?? 'AGENT_UNBOUND', auth?.message ?? 'Agent 身份校验失败');
    }
    return auth.agent;
  }

  /**
   * MCP 工具：miyoo_get_changes
   * 仅允许绑定到当前项目的聊天 Agent 读取已授权并开始投递/已通知的冻结批次快照；
   * 绝不返回未送出草稿、preparing 中间态或已废止批次。
   */
  /** @param {Record<string, any>} [opts] */
  async function agentGetChanges({
    projectDir,
    profileDir,
    agentId,
    trustedCaller = null,
    projectId: reqProjectId,
    batchId,
    hostAdapter = createDefaultHostAdapter(),
    now = new Date().toISOString(),
  } = {}) {
    const { projectReal, projectId, changesFile } = await assertSafeProjectDir(projectDir);
    const profile = await readSafeProfile({ projectReal, profileDir, projectId });
    const changesRes = await readOptionalDoc(changesFile);
    const doc = changesRes?.data ?? emptyChangesDoc(projectId);
    const dynamicMatch = await findBatchMatch({ projectDir: projectReal, profileDir, batches: doc.batches ?? [], trustedCaller, batchId, hostAdapter, allowDoneExecutor: true });
    const bound = assertAuthorizedBoundAgent({
      profile,
      projectId,
      requestedProjectId: reqProjectId,
      agentId,
      trustedCaller,
      dynamicMatch,
      hostAdapter,
    });
    if (doc.projectId !== projectId) {
      reject(403, 'PROJECT_MISMATCH', '修改单 projectId 与当前工作区不一致');
    }

    const recordNotifiedRead = async (/** @type {any[]} */ batches) => {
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
    };

    const readableStatuses = new Set([
      BATCH_STATUS.SENDING,
      BATCH_STATUS.NOTIFIED,
      BATCH_STATUS.ACKED,
      BATCH_STATUS.UNCONFIRMED,
      BATCH_STATUS.DONE,
    ]);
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
      .filter((/** @type {any} */ batch) => batch.agentId === bound.agentId && activeStatuses.has(batch.status));
    await recordNotifiedRead(matchingBatches);
    const matching = matchingBatches
      .map((/** @type {any} */ batch) => ({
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
   * 仅在绑定 Agent 显式接单时推进已开始投递/已通知的批次与条目至 acked，幂等重复接单不重复累计 ackedCount；
   * 同步更新统一会话轮次并触发 `onObserverUpdate`（`emitThreadStream`）流式进度。
   */
  /** @param {Record<string, any>} [opts] */
  async function agentAckChanges({
    projectDir, profileDir, agentId, trustedCaller = null, projectId: reqProjectId, batchId, payloadHash, note = '',
    hostAdapter = createDefaultHostAdapter(), now = new Date().toISOString(),
    presenceHub = null, onPresence = null, onObserverUpdate = null, withInternalWrite = null, onMutated = null,
  } = {}) {
    const { projectReal, projectId, changesFile, annotationsFile } = await assertSafeProjectDir(projectDir);
    return acquireProjectDocsLock(projectReal, ['annotations', 'changes'], () => runWithChangesWriteContext({ withInternalWrite, onMutated, projectDir: projectReal }, async () => {
    const profile = await readSafeProfile({ projectReal, profileDir, projectId });
    const existingChanges = await readOptionalDoc(changesFile);
    const explicitBatchId = typeof batchId === 'string' && batchId.trim() ? batchId.trim() : null;
    const dynamicMatch = await findBatchMatch({ projectDir: projectReal, profileDir, batches: existingChanges?.data?.batches ?? [], trustedCaller, batchId: explicitBatchId, hostAdapter, allowDoneExecutor: true });
    const bound = assertAuthorizedBoundAgent({
      profile,
      projectId,
      requestedProjectId: reqProjectId,
      agentId,
      trustedCaller,
      dynamicMatch,
      hostAdapter,
    });
    const delegatedExecutorSid = resolveDelegatedExecutorSid(dynamicMatch, trustedCaller);
    batchId = explicitBatchId ?? resolveAutoBatchIdForAck(existingChanges?.data?.batches ?? [], bound.agentId);
    if (!batchId) {
      reject(404, 'BATCH_NOT_FOUND', '当前没有待接单的修改单批次');
    }

    let ackedCount = 0;
    let idempotent = false;
    /** @type {string | null} */
    let resolvedTurnId = null;
    const saved = await retryAtomicChanges({
      changesFile,
      projectId,
      mutator: async (/** @type {any} */ current) => {
        const source = await readOptionalDoc(annotationsFile);
        current = syncCommentResolutions(current, source?.data, now);
        ackedCount = 0;
        idempotent = false;
        const batchIndex = (current.batches ?? []).findIndex((/** @type {any} */ entry) => entry.batchId === batchId);
        if (batchIndex < 0) reject(404, 'BATCH_NOT_FOUND', `找不到冻结批次 ${batchId}`);
        const batch = current.batches[batchIndex];
        if (batch.agentId !== bound.agentId) {
          reject(403, 'AGENT_MISMATCH', `批次 ${batchId} 归属其他 Agent，拒绝接单`);
        }
        assertDelegatedExecutorUncontested({ batch, delegatedExecutorSid, batchId, actionLabel: '接单', reject });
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
        resolvedTurnId = batch.turnId || allocateFallbackTurnId(batchId);
        if (batch.status === BATCH_STATUS.DONE) {
          idempotent = true;
          return current;
        }

        const frozenIds = new Set((batch.frozenItems ?? []).map((/** @type {any} */ fi) => fi.id));
        const nextItems = (current.items ?? []).map((/** @type {any} */ item) => {
          if (item.activeBatchId !== batchId && !frozenIds.has(item.id)) return item;
          if (item.activeBatchId !== batchId || item.legacyResolved) return item;
          if ([CHANGE_STATUS.ACKED, CHANGE_STATUS.DONE, CHANGE_STATUS.VERIFIED].includes(item.status)) return item;
          ackedCount += 1;
          return {
            ...item,
            status: CHANGE_STATUS.ACKED,
            turnId: item.turnId ?? resolvedTurnId,
            handledBy: bound.agentId,
            updatedAt: now,
          };
        });

        const needsExecutorLeaseWrite = Boolean(
          delegatedExecutorSid && normalizeOrcaSessionId(batch.executorSessionId) !== normalizeOrcaSessionId(delegatedExecutorSid),
        );
        if (batch.status === BATCH_STATUS.ACKED && ackedCount === 0 && !needsExecutorLeaseWrite) {
          idempotent = true;
          return current;
        }

        const nextBatches = [...current.batches];
        nextBatches[batchIndex] = {
          ...batch,
          turnId: resolvedTurnId,
          status: BATCH_STATUS.ACKED,
          deliveryState: 'acked',
          hasHostReceipt: true,
          ackedAt: batch.ackedAt ?? now,
          updatedAt: now,
          ...(needsExecutorLeaseWrite ? { executorSessionId: delegatedExecutorSid } : {}),
          ...(note ? { ackNote: String(note).slice(0, 500) } : {}),
        };
        return { ...current, items: nextItems, batches: nextBatches };
      },
    });

    const existingReceipt = await readDeliveryReceipt({ projectDir: projectReal, profileDir, batchId }).catch(error => {
      logMcpChangesError('agentAckChanges-readReceipt', error);
      return null;
    });
    const resolvedSessionId = existingReceipt?.sessionId ?? trustedCaller?.sessionId ?? null;
    await persistReceiptExecutorUpdate({
      projectReal, profileDir, projectId, existingReceipt, trustedCaller,
      turnId: resolvedTurnId, forceSave: ackedCount > 0, nextState: ackedCount > 0 ? 'acked' : null, now, scope: 'agentAckChanges-saveReceipt', onError: logMcpChangesError,
    });

    const ackedBatch = (saved.data.batches ?? []).find((/** @type {any} */ entry) => entry.batchId === batchId);
    const effectiveTurnId = ackedBatch?.turnId ?? resolvedTurnId ?? existingReceipt?.turnId ?? null;
    if (profileDir && effectiveTurnId && ackedBatch && ackedBatch.status !== BATCH_STATUS.DONE) {
      const existingTurn = await readThreadTurn({ projectDir: projectReal, profileDir, turnId: effectiveTurnId }).catch(error => {
        logMcpChangesError('agentAckChanges-readThreadTurn', error);
        return null;
      });
      const frozen = Array.isArray(ackedBatch.frozenItems) ? ackedBatch.frozenItems : [];
      const baseMessages = Array.isArray(existingTurn?.messages) && existingTurn.messages.length
        ? existingTurn.messages
        : buildUserMessagesFromFrozenItems(frozen, ackedBatch.frozenAt ?? now);
      await saveThreadTurn({
        projectDir: projectReal,
        profileDir,
        projectId,
        turn: {
          turnId: effectiveTurnId,
          batchId,
          sessionId: resolvedSessionId,
          agentId: bound.agentId,
          itemIds: frozen.map((/** @type {any} */ fi) => fi?.id).filter(Boolean),
          anchorIds: frozen.map((/** @type {any} */ fi) => fi?.anchorId).filter(Boolean),
          messages: baseMessages,
          replyExcerpt: note ? String(note).trim().slice(0, 600) : (existingTurn?.replyExcerpt ?? ''),
          status: 'running',
          source: 'mcp',
          createdAt: existingTurn?.createdAt ?? ackedBatch.frozenAt ?? now,
        },
      }).catch(error => logMcpChangesError('agentAckChanges-saveThreadTurn', error));
    }

    if (ackedBatch && ackedBatch.status !== BATCH_STATUS.DONE) {
      disposeQuietly(() => onObserverUpdate?.({
        sceneGroupId: existingReceipt?.sceneGroupId ?? null,
        agentId: bound.agentId,
        turnId: effectiveTurnId,
        batchId,
        itemId: ackedBatch.frozenItems?.[0]?.id ?? null,
        sessionId: resolvedSessionId,
        text: (typeof note === 'string' && note.trim()) ? note.trim() : '已接单，正在处理中…',
        status: 'streaming',
        updatedAt: now,
      }), error => logMcpChangesError('agentAckChanges-onObserverUpdate', error));
    }

    if (ackedBatch && ackedBatch.status !== BATCH_STATUS.DONE && (presenceHub || onPresence)) {
      const liveById = new Map((saved.data.items ?? []).map((/** @type {any} */ item) => [item.id, item]));
      const batchItems = (ackedBatch.frozenItems ?? []).map((/** @type {any} */ fi) => {
        const live = liveById.get(fi.id);
        return {
          ...fi,
          status: live?.status ?? CHANGE_STATUS.ACKED,
          legacyResolved: Boolean(live?.legacyResolved),
        };
      });
      await syncAggregatedBatchPresence({
        bound, batch: ackedBatch, doc: saved.data, batchItems, presenceHub, onPresence,
        logError: logMcpChangesError, scope: 'agentAckChanges-presence',
      });
    }

    if (!idempotent) onMutated?.({ doc: 'changes', etag: saved.etag, stat: saved.stat ?? null, patch: { op: 'ack_changes', batchId } });
    return {
      ok: true, idempotent, projectId, batchId, turnId: effectiveTurnId,
      agentId: bound.agentId, ackedCount, status: 'acked', items: attachSharedStyleGuidance(ackedBatch?.frozenItems),
    };
    }));
  }

  /**
   * MCP 工具：miyoo_report_changes
   * 逐项上报完成修改：最高仅可推进到 done（待验证），绝不可越权标为 verified；
   * 结算时将 `results[].summary` 回填至统一 `turnId`，调用 `saveThreadTurn` + `recordSessionTurn` 并写回 `item.turnId`。
   */
  /** @param {Record<string, any>} [opts] */
  async function agentReportChanges({
    projectDir, profileDir, agentId, trustedCaller = null, projectId: reqProjectId, batchId, results = [],
    hostAdapter = createDefaultHostAdapter(), now = new Date().toISOString(),
    presenceHub = null, onPresence = null, onObserverUpdate = null, withInternalWrite = null, onMutated = null,
  } = {}) {
    if (!Array.isArray(results) || !results.length) reject(422, 'PATCH_INVALID', 'miyoo_report_changes 必须提供非空 results 数组');
    const { projectReal, projectId, changesFile, annotationsFile, canvasFile } = await assertSafeProjectDir(projectDir);
    return acquireProjectDocsLock(projectReal, ['annotations', 'changes'], () => runWithChangesWriteContext({ withInternalWrite, onMutated, projectDir: projectReal }, async () => {
    const profile = await readSafeProfile({ projectReal, profileDir, projectId });
    const existingChanges = await readOptionalDoc(changesFile);
    const explicitBatchId = typeof batchId === 'string' && batchId.trim() ? batchId.trim() : null;
    const dynamicMatch = await findBatchMatch({ projectDir: projectReal, profileDir, batches: existingChanges?.data?.batches ?? [], trustedCaller, batchId: explicitBatchId, hostAdapter });
    const bound = assertAuthorizedBoundAgent({
      profile,
      projectId,
      requestedProjectId: reqProjectId,
      agentId,
      trustedCaller,
      dynamicMatch,
      hostAdapter,
    });
    const delegatedReportExecSid = resolveDelegatedExecutorSid(dynamicMatch, trustedCaller);
    batchId = explicitBatchId ?? resolveAutoBatchIdForReport(existingChanges?.data?.batches ?? [], bound.agentId, results);
    if (!batchId) {
      reject(404, 'BATCH_NOT_FOUND', '当前没有已接单待回报的修改单批次');
    }

    const existingReceipt = await readDeliveryReceipt({ projectDir: projectReal, profileDir, batchId }).catch(error => {
      logMcpChangesError('agentReportChanges-readReceipt', error);
      return null;
    });
    const resolvedSessionId = existingReceipt?.sessionId ?? trustedCaller?.sessionId ?? null;

    /** @type {any[]} */ const applied = [];
    /** @type {any[]} */ const ignored = [];
    /** @type {string | null} */ let resolvedTurnId = null;
    let batchAllHandled = false;

    const savedReport = await retryAtomicChanges({
      changesFile,
      projectId,
      mutator: async (/** @type {any} */ current) => {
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

        const batchIndex = (synced.batches ?? []).findIndex((/** @type {any} */ entry) => entry.batchId === batchId);
        if (batchIndex < 0) reject(404, 'BATCH_NOT_FOUND', `找不到冻结批次 ${batchId}`);
        const batch = synced.batches[batchIndex];
        if (batch.agentId !== bound.agentId) {
          reject(403, 'AGENT_MISMATCH', `批次 ${batchId} 归属其他 Agent，拒绝提交修改回执`);
        }
        assertDelegatedExecutorUncontested({ batch, delegatedExecutorSid: delegatedReportExecSid, batchId, actionLabel: '回报', reject });
        if (batch.status === BATCH_STATUS.SUPERSEDED) {
          reject(409, 'BATCH_SUPERSEDED', `批次 ${batchId} 已被废止失效，拒绝接受旧批次回执`);
        }
        if (![BATCH_STATUS.ACKED, BATCH_STATUS.DONE].includes(batch.status)) {
          reject(409, 'BATCH_NOT_ACKED', `批次 ${batchId} 尚未经过 miyoo_ack_changes 确认接单（当前状态：${batch.status}）`);
        }

        resolvedTurnId = batch.turnId ?? existingReceipt?.turnId ?? allocateFallbackTurnId(batchId);
        const frozenById = new Map((batch.frozenItems ?? []).map((/** @type {any} */ fi) => [fi.id, fi]));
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

        const nextItems = synced.items.map((/** @type {any} */ item) => {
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
          const nextSummary = typeof entry.summary === 'string' ? entry.summary : (item.agentSummary ?? '');
          return {
            ...item,
            // 明确只到 done（待验证），绝不写为 verified。
            status: CHANGE_STATUS.DONE,
            turnId: resolvedTurnId,
            sessionId: resolvedSessionId ?? item.sessionId ?? null,
            deliveredRevision: Math.max(item.deliveredRevision ?? 0, entry.revision),
            deliveredReplyCount: item.kind === 'comment' ? (frozen.replyCount ?? item.syncedReplyCount ?? 0) : 0,
            hasUnverifiedFollowUp: false,
            activeBatchId: null,
            pendingDeliveredRevision: null,
            handledBy: bound.agentId,
            agentSummary: nextSummary,
            agentReplyExcerpt: nextSummary || item.agentReplyExcerpt || '',
            updatedAt: now,
          };
        });

        for (const [id] of reportById) {
          if (!synced.items.some((/** @type {any} */ item) => item.id === id)) {
            ignored.push({ id, reason: 'item_not_found' });
          }
        }

        const itemById = new Map(nextItems.map((/** @type {any} */ item) => [item.id, item]));
        const allBatchItemsHandled = (batch.frozenItems ?? []).every((/** @type {any} */ fi) => {
          const live = itemById.get(fi.id);
          return !live
            || live.status === CHANGE_STATUS.VERIFIED
            || (live.status === CHANGE_STATUS.DONE && (live.deliveredRevision ?? 0) >= fi.revision)
            || (live.revision ?? 1) > fi.revision;
        });
        batchAllHandled = allBatchItemsHandled;

        const needsReportExecLease = Boolean(
          delegatedReportExecSid && !normalizeOrcaSessionId(batch.executorSessionId),
        );
        const nextBatches = [...synced.batches];
        nextBatches[batchIndex] = {
          ...batch,
          turnId: resolvedTurnId,
          status: allBatchItemsHandled ? BATCH_STATUS.DONE : BATCH_STATUS.ACKED,
          deliveryState: allBatchItemsHandled ? 'done' : 'acked',
          ...(needsReportExecLease ? { executorSessionId: delegatedReportExecSid } : {}),
          reportedAt: now,
          updatedAt: now,
        };
        const releasedBatches = allBatchItemsHandled
          ? releaseQueuedBatchesForAgent(nextBatches, batch.agentId, now)
          : nextBatches;

        return { ...synced, items: nextItems, batches: releasedBatches };
      },
    });

    const reportedBatch = (savedReport.data.batches ?? []).find((/** @type {any} */ entry) => entry.batchId === batchId);
    const effectiveTurnId = reportedBatch?.turnId ?? resolvedTurnId;
    if (applied.length > 0 && effectiveTurnId) {
      const appliedSet = new Set(applied);
      const appliedResults = results.filter((/** @type {any} */ r) => appliedSet.has(r?.id));
      const replySummary = summarizeMcpResults(appliedResults);
      const frozen = Array.isArray(reportedBatch?.frozenItems) ? reportedBatch.frozenItems : [];

      if (profileDir) {
        const existingTurn = await readThreadTurn({ projectDir: projectReal, profileDir, turnId: effectiveTurnId }).catch(error => {
          logMcpChangesError('agentReportChanges-readThreadTurn', error);
          return null;
        });
        const baseMessages = Array.isArray(existingTurn?.messages) && existingTurn.messages.length
          ? existingTurn.messages.filter((/** @type {any} */ m) => m?.role === 'user')
          : buildUserMessagesFromFrozenItems(frozen, reportedBatch?.frozenAt ?? now);
        const assistantMsg = {
          index: baseMessages.length,
          id: `mcp_report_${batchId}_${applied.length}`,
          role: 'assistant',
          kind: 'message',
          text: replySummary,
          ts: now,
        };
        const mergedMessages = [...baseMessages, assistantMsg];

        await saveThreadTurn({
          projectDir: projectReal,
          profileDir,
          projectId,
          turn: {
            turnId: effectiveTurnId,
            batchId,
            sessionId: resolvedSessionId,
            agentId: bound.agentId,
            itemIds: frozen.map((/** @type {any} */ fi) => fi?.id).filter(Boolean),
            anchorIds: frozen.map((/** @type {any} */ fi) => fi?.anchorId).filter(Boolean),
            messages: mergedMessages,
            replyExcerpt: replySummary,
            status: batchAllHandled ? 'done' : 'running',
            source: 'mcp',
            createdAt: existingTurn?.createdAt ?? reportedBatch?.frozenAt ?? now,
          },
        }).catch(error => logMcpChangesError('agentReportChanges-saveThreadTurn', error));

        if (resolvedSessionId) {
          const promptLen = typeof existingReceipt?.messageText === 'string' ? existingReceipt.messageText.length : 0;
          await recordSessionTurn({
            projectDir: projectReal,
            profileDir,
            projectId,
            sessionId: resolvedSessionId,
            addedTokens: Math.max(1, Math.ceil((promptLen + replySummary.length) / 3)),
            now,
          }).catch(error => logMcpChangesError('agentReportChanges-recordSessionTurn', error));
        }
        await persistReceiptExecutorUpdate({
          projectReal, profileDir, projectId, existingReceipt, trustedCaller,
          turnId: existingReceipt?.turnId ?? effectiveTurnId, forceSave: Boolean(existingReceipt && !existingReceipt.turnId), nextState: null, now, scope: 'agentReportChanges-saveReceipt', onError: logMcpChangesError,
        });
      }

      disposeQuietly(() => onObserverUpdate?.({
        sceneGroupId: existingReceipt?.sceneGroupId ?? null,
        agentId: bound.agentId,
        turnId: effectiveTurnId,
        batchId,
        itemId: applied[0] ?? reportedBatch?.frozenItems?.[0]?.id ?? null,
        sessionId: resolvedSessionId,
        text: replySummary,
        status: batchAllHandled ? 'done' : 'streaming',
        updatedAt: now,
      }), error => logMcpChangesError('agentReportChanges-onObserverUpdate', error));
    }

    const pendingBatches = (savedReport.data.batches ?? []).filter((/** @type {any} */ entry) => (
      entry.agentId === bound.agentId
      && [BATCH_STATUS.NOTIFIED, BATCH_STATUS.SENDING, BATCH_STATUS.UNCONFIRMED].includes(entry.status)
    ));

    if (presenceHub || onPresence) {
      if (reportedBatch) {
        const liveById = new Map((savedReport.data.items ?? []).map((/** @type {any} */ item) => [item.id, item]));
        const batchItems = (reportedBatch.frozenItems ?? []).map((/** @type {any} */ fi) => {
          const live = liveById.get(fi.id);
          return {
            ...fi,
            status: live?.status ?? (reportedBatch.status === BATCH_STATUS.DONE ? CHANGE_STATUS.DONE : CHANGE_STATUS.ACKED),
            legacyResolved: Boolean(live?.legacyResolved),
          };
        });
        await syncAggregatedBatchPresence({
          bound, batch: reportedBatch, doc: savedReport.data, batchItems, presenceHub, onPresence,
          logError: logMcpChangesError, scope: 'agentReportChanges-presence',
        });
      }
    }

    if (applied.length > 0) onMutated?.({ doc: 'changes', etag: savedReport.etag, stat: savedReport.stat ?? null, patch: { op: 'report_changes', batchId, applied } });
    return {
      ok: applied.length > 0, projectId, batchId, turnId: effectiveTurnId, agentId: bound.agentId,
      applied, ignored, nextStatus: applied.length > 0 ? CHANGE_STATUS.DONE : null,
      pendingBatchCount: pendingBatches.length, nextBatchIds: pendingBatches.map((/** @type {any} */ entry) => entry.batchId),
    };
    }));
  }

  return { agentGetChanges, agentAckChanges, agentReportChanges };
}
