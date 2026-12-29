// @ts-check
import {
  CHANGE_STATUS,
  DELIVERY_PHASE,
  isOpenChangeItem,
} from './change-sheet-state.mjs';

export function resolveTargetBinding(/** @type {any} */ bindings, /** @type {any} */ { projectId, serviceId = null, sceneId = null } = {}) {
  if (!bindings || typeof bindings !== 'object') {
    return { ok: false, reason: 'unbound', message: '当前项目未配置 Agent 绑定' };
  }
  if (bindings.projectId && projectId && bindings.projectId !== projectId) {
    return { ok: false, reason: 'project_mismatch', message: '目标项目与当前绑定不一致，已阻止跨项目串单' };
  }

  const candidates = [];
  if (sceneId && bindings.scenes?.[sceneId]) candidates.push(bindings.scenes[sceneId]);
  if (!candidates.length && serviceId && bindings.services?.[serviceId]) candidates.push(bindings.services[serviceId]);
  if (!candidates.length && bindings.defaultAgent) candidates.push(bindings.defaultAgent);

  if (!candidates.length) {
    return { ok: false, reason: 'unbound', message: '未找到匹配的已绑定 Agent，请先在项目配置中绑定' };
  }
  if (candidates.length > 1) {
    return { ok: false, reason: 'ambiguous', message: '存在多个冲突的 Agent 绑定，已取消自动猜测' };
  }

  const target = candidates[0];
  if (!target?.agentId) {
    return { ok: false, reason: 'unbound', message: 'Agent 绑定信息缺少有效标识' };
  }
  if (target.ambiguous) {
    return { ok: false, reason: 'ambiguous', message: '该服务存在歧义绑定，请明确单一 Agent' };
  }
  if (target.online === false) {
    return { ok: false, reason: 'offline', message: `${target.label || target.agentId} 当前离线，已保留原修改单` };
  }
  if (target.channel === 'none' || target.canWake === false) {
    return { ok: false, reason: 'channel_unavailable', message: '当前宿主缺少受支持的主动唤醒通道，未能通知 Agent' };
  }

  return {
    ok: true,
    agentId: target.agentId,
    agentLabel: target.label || target.agentId,
    channel: target.channel || 'mcp',
  };
}

/**
 * 计算本次应交付的条目（支持首次交付与仅发新增/有补评的返修项）：
 * - 已验证条目绝不再发；
 * - 旧「已处理」且无新增/补评的条目不误发；
 * - 返修时仅发新增待改项或 revision > deliveredRevision 的未验证返修项。
 */
export function selectDeliverableItems(/** @type {any} */ state) {
  const rawItems = Array.isArray(state) ? state : (state?.items ?? []);
  const openItems = rawItems.filter((/** @type {any} */ item) =>
    isOpenChangeItem(item)
    && item.anchorState !== 'orphaned'
    && item.anchorState !== 'missing');
  const hasPriorDelivery = openItems.some((/** @type {any} */ item) => (item.deliveredRevision ?? 0) > 0);
  if (!hasPriorDelivery) {
    return openItems.filter((/** @type {any} */ item) => {
      const rev = item.revision ?? 1;
      const pendingRev = item.pendingDeliveredRevision ?? 0;
      if (item.activeBatchId && pendingRev >= rev && !item.hasUnverifiedFollowUp) return false;
      return item.status === CHANGE_STATUS.PENDING;
    });
  }
  return openItems.filter((/** @type {any} */ item) => {
    const rev = item.revision ?? 1;
    const pendingRev = item.pendingDeliveredRevision ?? 0;
    const deliveredRev = item.deliveredRevision ?? 0;
    if (item.activeBatchId && pendingRev >= rev && !item.hasUnverifiedFollowUp) return false;
    return item.status === CHANGE_STATUS.PENDING
      || item.hasUnverifiedFollowUp
      || (rev > deliveredRev && rev > pendingRev);
  });
}

export function buildAgentDeliveryPayload(/** @type {any} */ state, /** @type {any} */ { batchId, generatedAt = new Date().toISOString() } = {}) {
  const deliverable = selectDeliverableItems(state);
  return {
    schema: 'miyoo-change-batch/1',
    projectId: state.projectId,
    batchId,
    generatedAt,
    items: deliverable.map((/** @type {any} */ item) => ({
      id: item.id,
      kind: item.kind,
      revision: item.revision ?? 1,
      sceneId: item.sceneId,
      sceneTitle: item.sceneTitle,
      route: item.route,
      serviceId: item.serviceId ?? null,
      selector: item.selector || null,
      elementText: item.elementText || null,
      point: item.point ?? null,
      anchor: item.anchor ?? null,
      ...(item.kind === 'style'
        ? {
            prop: item.prop,
            label: item.label,
            before: item.before,
            after: item.after,
            token: item.token ?? null,
            note: item.note || '',
            ...(item.scopeMode != null && { scopeMode: item.scopeMode }),
            ...(item.ruleSelector != null && { ruleSelector: item.ruleSelector }),
            ...(item.fallbackSignature != null && { fallbackSignature: item.fallbackSignature }),
            ...(item.affectedCount != null && { affectedCount: item.affectedCount }),
            ...(item.affectedScenes != null && { affectedScenes: item.affectedScenes }),
          }
        : {
            text: item.text ?? item.summary ?? '',
            author: item.author ?? null,
            attachments: (item.attachments ?? []).map((/** @type {any} */ att) => ({
              id: att.id,
              kind: att.kind,
              name: att.name,
            })),
            replies: (item.replies ?? []).map((/** @type {any} */ reply) => ({
              id: reply.id,
              author: reply.author,
              text: reply.text,
              createdAt: reply.createdAt,
              attachments: (reply['x-attachments'] ?? []).map((/** @type {any} */ att) => ({
                id: att.id,
                kind: att.kind,
                name: att.name,
              })),
            })),
          }),
    })),
  };
}

export function beginAgentDelivery(/** @type {any} */ state, /** @type {any} */ {
  projectId,
  bindings,
  batchId,
  requestId,
  now = new Date().toISOString(),
} = {}) {
  if (projectId && projectId !== state.projectId) {
    return {
      ok: false,
      reason: 'project_mismatch',
      message: '请求项目与当前修改单项目不一致，已拒绝派单',
      state,
    };
  }

  if (state.delivery.inFlight) {
    return {
      ok: false,
      reason: 'in_flight',
      message: '正在通知 Agent，请勿重复点击',
      state,
    };
  }

  const deliverable = selectDeliverableItems(state);
  if (!deliverable.length) {
    return {
      ok: false,
      reason: 'empty',
      message: '当前没有需要交付的新增修改或返修评论',
      state,
    };
  }

  const first = deliverable[0];
  const routing = resolveTargetBinding(bindings, {
    projectId: state.projectId,
    serviceId: first.serviceId ?? null,
    sceneId: first.sceneId,
  });

  if (!routing.ok) {
    return {
      ok: false,
      reason: routing.reason,
      message: routing.message,
      state: {
        ...state,
        delivery: {
          ...state.delivery,
          phase: DELIVERY_PHASE.ERROR,
          inFlight: false,
          reason: routing.reason,
          message: routing.message,
          updatedAt: now,
        },
      },
    };
  }

  const resolvedBatchId = batchId || `batch-${Date.now()}`;
  const payload = buildAgentDeliveryPayload(state, { batchId: resolvedBatchId, generatedAt: now });
  const targetIds = new Set(deliverable.map((/** @type {any} */ item) => item.id));

  const nextItems = state.items.map((/** @type {any} */ item) => (
    targetIds.has(item.id)
      ? {
          ...item,
          status: CHANGE_STATUS.NOTIFIED,
          activeBatchId: resolvedBatchId,
          pendingDeliveredRevision: item.revision ?? 1,
          updatedAt: now,
        }
      : item
  ));

  return {
    ok: true,
    batchId: resolvedBatchId,
    routing,
    payload,
    state: {
      ...state,
      items: nextItems,
      delivery: {
        phase: DELIVERY_PHASE.NOTIFYING,
        inFlight: true,
        batchId: resolvedBatchId,
        requestId: requestId || resolvedBatchId,
        agentId: routing.agentId,
        agentLabel: routing.agentLabel,
        reason: null,
        message: `正在通知 ${routing.agentLabel}…`,
        updatedAt: now,
      },
    },
  };
}

export function completeAgentDeliveryAttempt(/** @type {any} */ state, /** @type {any} */ {
  batchId,
  ok,
  reason = null,
  message = '',
  now = new Date().toISOString(),
} = {}) {
  if (state.delivery.batchId && batchId && state.delivery.batchId !== batchId) {
    return state;
  }

  if (!ok) {
    const rolledBack = state.items.map((/** @type {any} */ item) => {
      if (item.activeBatchId !== batchId) return item;
      return {
        ...item,
        status: (item.deliveredRevision ?? 0) > 0 && !item.hasUnverifiedFollowUp
          ? CHANGE_STATUS.DONE
          : CHANGE_STATUS.PENDING,
        activeBatchId: null,
        pendingDeliveredRevision: null,
        updatedAt: now,
      };
    });
    return {
      ...state,
      items: rolledBack,
      delivery: {
        ...state.delivery,
        phase: DELIVERY_PHASE.ERROR,
        inFlight: false,
        reason: reason || 'delivery_failed',
        message: message || '通知未成功到达 Agent，原修改单已保留，可重试',
        updatedAt: now,
      },
    };
  }

  return {
    ...state,
    delivery: {
      ...state.delivery,
      phase: DELIVERY_PHASE.NOTIFIED,
      inFlight: false,
      reason: null,
      message: message || `已通知 ${state.delivery.agentLabel || 'Agent'}，等待确认接单`,
      updatedAt: now,
    },
  };
}

export function applyAgentAck(/** @type {any} */ state, /** @type {any} */ {
  projectId,
  batchId,
  agentId,
  now = new Date().toISOString(),
} = {}) {
  if (projectId && projectId !== state.projectId) {
    return { ok: false, reason: 'project_mismatch', state };
  }
  if (!batchId || (state.delivery.batchId && state.delivery.batchId !== batchId)) {
    return { ok: false, reason: 'stale_batch', state };
  }

  let ackedCount = 0;
  const items = state.items.map((/** @type {any} */ item) => {
    if (item.activeBatchId !== batchId || item.status === CHANGE_STATUS.VERIFIED) return item;
    ackedCount += 1;
    return {
      ...item,
      status: CHANGE_STATUS.ACKED,
      handledBy: agentId || state.delivery.agentId,
      updatedAt: now,
    };
  });

  if (!ackedCount) return { ok: false, reason: 'no_matching_items', state };

  return {
    ok: true,
    ackedCount,
    state: {
      ...state,
      items,
      delivery: {
        ...state.delivery,
        phase: DELIVERY_PHASE.ACKED,
        inFlight: false,
        agentId: agentId || state.delivery.agentId,
        reason: null,
        message: `${state.delivery.agentLabel || agentId || 'Agent'} 修改中…`,
        updatedAt: now,
      },
    },
  };
}

export function applyAgentReport(/** @type {any} */ state, /** @type {any} */ {
  projectId,
  batchId,
  agentId,
  results = [],
  now = new Date().toISOString(),
} = {}) {
  if (projectId && projectId !== state.projectId) {
    return { ok: false, reason: 'project_mismatch', ignored: results.map((/** @type {any} */ r) => r.id), state };
  }

  const byId = new Map(results.map((/** @type {any} */ entry) => [entry.id, entry]));
  const applied = /** @type {any[]} */ ([]);
  const ignored = /** @type {any[]} */ ([]);

  const items = state.items.map((/** @type {any} */ item) => {
    const report = byId.get(item.id);
    if (!report) return item;

    if (item.status === CHANGE_STATUS.VERIFIED) {
      ignored.push({ id: item.id, reason: 'already_verified' });
      return item;
    }

    const reportedRev = Number.isFinite(report.revision)
      ? report.revision
      : (item.pendingDeliveredRevision ?? item.revision ?? 1);

    // 迟到回报保护：旧批次或旧修订号的回报绝不覆盖更新后的评论或新编辑。
    if ((batchId && item.activeBatchId && batchId !== item.activeBatchId && reportedRev < (item.revision ?? 1))
      || reportedRev < (item.revision ?? 1)) {
      ignored.push({ id: item.id, reason: 'stale_revision' });
      return item;
    }

    applied.push(item.id);
    return {
      ...item,
      status: CHANGE_STATUS.DONE,
      deliveredRevision: Math.max(item.deliveredRevision ?? 0, reportedRev),
      deliveredReplyCount: item.replies?.length ?? 0,
      hasUnverifiedFollowUp: false,
      activeBatchId: null,
      pendingDeliveredRevision: null,
      handledBy: agentId || item.handledBy || state.delivery.agentId,
      agentSummary: report.summary || item.agentSummary || '',
      updatedAt: now,
    };
  });

  const nextState = {
    ...state,
    items,
    delivery: applied.length ? {
      ...state.delivery,
      phase: DELIVERY_PHASE.DONE,
      inFlight: false,
      reason: null,
      message: 'Agent 已改完，等待人工刷新页面并验收',
      updatedAt: now,
    } : state.delivery,
  };

  return { ok: applied.length > 0, applied, ignored, state: nextState };
}

export function pickEffectiveLatestBatch(/** @type {any} */ batches = []) {
  for (let idx = batches.length - 1; idx >= 0; idx -= 1) {
    const batch = batches[idx];
    if (!batch) continue;
    if (batch.status === 'superseded' && batch.errorReason === 'recalled_by_user') {
      continue;
    }
    return batch;
  }
  return null;
}
