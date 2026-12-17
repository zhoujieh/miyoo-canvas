export const CHANGE_STATUS = Object.freeze({
  PENDING: 'pending',
  NOTIFIED: 'notified',
  ACKED: 'acked',
  REPLIED: 'replied',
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

export const UNIFIED_STATE_LABELS = Object.freeze({
  [UNIFIED_CHANGE_STATE.PENDING]: '待发送',
  [UNIFIED_CHANGE_STATE.QUEUED]: '排队中',
  [UNIFIED_CHANGE_STATE.PROCESSING]: '处理中',
  [UNIFIED_CHANGE_STATE.AWAITING_VERIFY]: '待验证',
  [UNIFIED_CHANGE_STATE.VERIFIED]: '已验证',
});

const AGENT_BRAND_PATTERNS = [
  { brand: 'claude', pattern: /claude|anthropic/i },
  { brand: 'antigravity', pattern: /antigravity|\bagy\b/i },
  { brand: 'codex', pattern: /codex|openai/i },
  { brand: 'cursor', pattern: /cursor/i },
  { brand: 'copilot', pattern: /copilot/i },
];

function inferUnifiedAgentBrand(agent) {
  if (typeof agent?.brand === 'string' && agent.brand.trim()) {
    const rawBrand = agent.brand.trim().toLowerCase();
    if (AGENT_BRAND_PATTERNS.some(entry => entry.brand === rawBrand)) return rawBrand;
  }
  const candidates = [agent?.clientInfo?.name, agent?.agentType, agent?.name, agent?.label, agent?.agentLabel, agent?.agentId]
    .filter(value => typeof value === 'string' && value.trim());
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
  } else if (item.status === CHANGE_STATUS.DONE || item.status === CHANGE_STATUS.REPLIED) {
    const upToDate = !item.hasUnverifiedFollowUp && (item.revision ?? 1) <= (item.deliveredRevision ?? 0);
    if (upToDate) {
      unifiedState = UNIFIED_CHANGE_STATE.AWAITING_VERIFY;
    } else if (activeBatch?.status === 'acked') {
      unifiedState = UNIFIED_CHANGE_STATE.PROCESSING;
    } else if (item.activeBatchId) {
      unifiedState = UNIFIED_CHANGE_STATE.QUEUED;
    } else {
      unifiedState = UNIFIED_CHANGE_STATE.PENDING;
    }
  } else if (item.status === CHANGE_STATUS.ACKED) {
    unifiedState = (activeBatch?.status === 'done' || activeBatch?.status === 'replied')
      ? UNIFIED_CHANGE_STATE.AWAITING_VERIFY
      : UNIFIED_CHANGE_STATE.PROCESSING;
  } else if (item.status === CHANGE_STATUS.NOTIFIED) {
    if (activeBatch?.status === 'acked' || (activeBatch?.dispatchOptions?.dispatchMode === 'orca-direct' && activeBatch?.hasHostReceipt)) {
      unifiedState = UNIFIED_CHANGE_STATE.PROCESSING;
    } else if (activeBatch?.status === 'done' || activeBatch?.status === 'replied') {
      unifiedState = UNIFIED_CHANGE_STATE.AWAITING_VERIFY;
    } else {
      unifiedState = UNIFIED_CHANGE_STATE.QUEUED;
    }
  } else if (item.activeBatchId) {
    unifiedState = activeBatch?.status === 'acked'
      ? UNIFIED_CHANGE_STATE.PROCESSING
      : UNIFIED_CHANGE_STATE.QUEUED;
  }

  const batchSummary = activeBatch
    ? {
        batchId: activeBatch.batchId,
        status: activeBatch.status,
        frozenAt: activeBatch.frozenAt ?? null,
        ackedAt: activeBatch.ackedAt ?? null,
        reportedAt: activeBatch.reportedAt ?? null,
        recallable: item.status === CHANGE_STATUS.NOTIFIED && activeBatch.status === 'notified',
      }
    : (item.batch ?? (lastBatch
        ? {
            batchId: lastBatch.batchId,
            status: lastBatch.status,
            frozenAt: lastBatch.frozenAt ?? null,
            ackedAt: lastBatch.ackedAt ?? null,
            reportedAt: lastBatch.reportedAt ?? null,
            recallable: false,
          }
        : null));

  const resolvedAgentId = activeBatch?.agentId || item.agent?.agentId || item.handledBy || lastBatch?.agentId || null;
  const connected = resolvedAgentId && agentsById ? (agentsById.get(resolvedAgentId) ?? null) : null;
  const resolvedLabel = connected?.name || activeBatch?.agentLabel || item.agent?.agentLabel || lastBatch?.agentLabel || resolvedAgentId;
  const brand = connected
    ? inferUnifiedAgentBrand(connected)
    : (item.agent?.brand ?? (resolvedLabel ? inferUnifiedAgentBrand({ name: resolvedLabel }) : null));
  const boardId = item.boardId ?? item.sceneId ?? null;

  return {
    unifiedState,
    unifiedLabel: unifiedState === UNIFIED_CHANGE_STATE.AWAITING_VERIFY && item.status === CHANGE_STATUS.REPLIED
      ? 'Agent 已回复，待你验收'
      : (UNIFIED_STATE_LABELS[unifiedState] ?? '待发送'),
    boardId,
    anchorInfo: item.anchorInfo ?? {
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
    batch: batchSummary,
    agent: resolvedAgentId
      ? {
          agentId: resolvedAgentId,
          agentLabel: resolvedLabel,
          agentType: connected?.agentType ?? item.agent?.agentType ?? null,
          brand,
          color: connected?.displayColor ?? connected?.color ?? item.agent?.color ?? null,
        }
      : null,
  };
}

export function resolveUnifiedChangeState(item, batches = []) {
  if (!item) return UNIFIED_CHANGE_STATE.PENDING;
  const batchesById = batches?.length ? new Map(batches.map(b => [b.batchId, b])) : null;
  return resolveUnifiedChangeItemState(item, { batchesById }).unifiedState;
}

export const DELIVERY_PHASE = Object.freeze({
  IDLE: 'idle',
  NOTIFYING: 'notifying',
  NOTIFIED: 'notified',
  ACKED: 'acked',
  DONE: 'done',
  UNCONFIRMED: 'unconfirmed',
  ERROR: 'error',
});

const KIND_DESCRIPTORS = Object.freeze({
  style: Object.freeze({ kind: 'style', badgeLabel: '属性', iconName: 'PaintbrushVertical' }),
  comment: Object.freeze({ kind: 'comment', badgeLabel: '评论', iconName: 'MessageSquare' }),
  layout: Object.freeze({ kind: 'layout', badgeLabel: '布局', iconName: 'Layers' }),
  content: Object.freeze({ kind: 'content', badgeLabel: '文案', iconName: 'FileText' }),
});

export function describeChangeKind(kind, customLabel) {
  const known = KIND_DESCRIPTORS[kind];
  if (known) return known;
  return {
    kind: kind || 'custom',
    badgeLabel: customLabel || '变更',
    iconName: 'FileText',
  };
}

export const styleItemKey = (sceneId, selector, prop) => `style:${sceneId}::${selector}::${prop}`;

const itemRoute = route => route || '/';

/**
 * 样式草稿按 画板 + 完整路由 + 选择器 + 属性 区分。
 * 旧数据的 id 不含路由，沿用并按其记录的路由匹配；同一画板另一页面出现相同选择器和属性时，
 * id 追加路由后缀。服务端使用同一规则，保证两端 id 一致。
 */
// 样式条目属于完整路由。其他页面的草稿不能当作当前页面的已有条目。
export function sameStyleRoute(item, route) {
  return itemRoute(item?.route) === itemRoute(route);
}

// 定位样式条目前核对当前预览页面，条目没有记录路由或页面尚未上报路由时不拦截。
export function styleItemOnOtherPage(item, frameRoute) {
  return item?.kind === 'style' && Boolean(item.route) && Boolean(frameRoute) && item.route !== frameRoute;
}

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
  const wanted = itemRoute(route);
  const legacy = items.findIndex(item => item.id === base);
  if (legacy >= 0 && itemRoute(items[legacy].route) === wanted) return { id: base, index: legacy };
  const suffixed = `${base}@${wanted}`;
  const index = items.findIndex(item => item.id === suffixed);
  if (index >= 0) return { id: suffixed, index };
  return { id: legacy < 0 ? base : suffixed, index: -1 };
}
export const commentItemKey = annotationId => `comment:${annotationId}`;

export function isOpenChangeItem(item) {
  if (!item || item.legacyResolved || item.removedFromSource) return false;
  if (item.anchorState === 'orphaned' && item.status === CHANGE_STATUS.PENDING) return false;
  return item.status !== CHANGE_STATUS.VERIFIED;
}

export function canVerifyItem(item) {
  if (!item || item.legacyResolved || item.removedFromSource) return false;
  return (item.status === CHANGE_STATUS.DONE || item.status === CHANGE_STATUS.REPLIED)
    && !item.hasUnverifiedFollowUp
    && (item.revision ?? 1) <= (item.deliveredRevision ?? 0);
}

export function sameReviewVersion(item, latest) {
  return canVerifyItem(item) && canVerifyItem(latest) && item.id === latest.id
    && item.projectId === latest.projectId && item.createdAt === latest.createdAt
    && item.revision === latest.revision && item.deliveredRevision === latest.deliveredRevision
    && item.updatedAt === latest.updatedAt;
}

export const styleReplyKey = item => JSON.stringify([item.id, item.createdAt]);

export function canReplyToItem(item) {
  return item && !item.legacyResolved && !item.removedFromSource && item.status !== CHANGE_STATUS.VERIFIED
    && (item.kind !== 'style' || !['missing', 'orphaned'].includes(item.anchorState))
    && ((item.deliveredRevision ?? 0) > 0 || item.status === CHANGE_STATUS.DONE || item.status === CHANGE_STATUS.REPLIED || item.hasUnverifiedFollowUp);
}

export function createChangeSheetState({
  projectId,
  items = [],
  delivery = null,
  selectedItemId = null,
} = {}) {
  if (!projectId || typeof projectId !== 'string') {
    throw new Error('修改单必须绑定明确的 projectId');
  }
  return {
    schema: 'miyoo-unified-change-sheet/1',
    projectId,
    items: items.map(item => ({ ...item })),
    selectedItemId,
    delivery: delivery ?? {
      phase: DELIVERY_PHASE.IDLE,
      inFlight: false,
      batchId: null,
      requestId: null,
      agentId: null,
      agentLabel: null,
      reason: null,
      message: '',
      updatedAt: null,
    },
  };
}

/**
 * 合并同一目标、同一属性的连续样式调整：
 * - 保留最早 before 与最新 after，始终仅算 1 项；
 * - 若未发送草稿被撤销/调回原值（after === before 且无 token），自动从待改草稿中移除。
 */
export function upsertStyleChanges(state, {
  page,
  element,
  changes = [],
  note = '',
  sharedMeta = null,
  now = new Date().toISOString(),
}) {
  if (!page?.sceneId || !element?.selector) return state;
  const nextItems = [...state.items];
  const scopeMode = sharedMeta?.scopeMode;
  const ruleSelector = sharedMeta?.ruleSelector;
  const fallbackSignature = sharedMeta?.fallbackSignature;
  const affectedCount = sharedMeta?.affectedCount;
  const affectedScenes = Array.isArray(sharedMeta?.affectedScenes)
    ? [...new Set(sharedMeta.affectedScenes)]
    : sharedMeta?.affectedScenes;

  for (const change of changes) {
    if (!change?.prop) continue;
    const { id, index } = resolveStyleItemId(nextItems, {
      sceneId: page.sceneId,
      selector: element.selector,
      prop: change.prop,
      route: page.route,
      serviceId: page.serviceId ?? null,
      scopeMode: scopeMode ?? null,
      ruleSelector: ruleSelector ?? null,
      fallbackSignature: fallbackSignature ?? null,
    });
    const existingIndex = index >= 0 ? index : undefined;
    const existing = existingIndex !== undefined ? nextItems[existingIndex] : null;
    const baselineBefore = existing ? existing.before : change.before;
    const revertedToOriginal = change.after === baselineBefore && !change.token;

    if (existing) {
      const unpublished = existing.status === CHANGE_STATUS.PENDING && (existing.deliveredRevision ?? 0) === 0;
      if (revertedToOriginal && unpublished) {
        nextItems.splice(existingIndex, 1);
        continue;
      }
      const valueChanged = existing.after !== change.after || existing.note !== (note || existing.note);
      const nextRevision = valueChanged ? (existing.revision ?? 1) + 1 : (existing.revision ?? 1);
      const nextStatus = valueChanged && existing.status !== CHANGE_STATUS.PENDING
        ? CHANGE_STATUS.PENDING
        : existing.status;
      nextItems[existingIndex] = {
        ...existing,
        sceneTitle: page.sceneTitle ?? existing.sceneTitle,
        route: page.route ?? existing.route,
        device: page.device ?? existing.device,
        serviceId: page.serviceId ?? existing.serviceId,
        elementText: element.text ?? existing.elementText,
        tag: element.tag ?? existing.tag,
        label: change.label ?? existing.label ?? change.prop,
        after: change.after,
        token: change.token ?? null,
        note: note !== undefined ? note : existing.note,
        ...(scopeMode !== undefined ? { scopeMode } : {}),
        ...(ruleSelector !== undefined ? { ruleSelector } : {}),
        ...(fallbackSignature !== undefined ? { fallbackSignature } : {}),
        ...(affectedCount !== undefined ? { affectedCount } : {}),
        ...(affectedScenes !== undefined ? { affectedScenes } : {}),
        status: nextStatus,
        revision: nextRevision,
        hasUnverifiedFollowUp: valueChanged && (existing.deliveredRevision ?? 0) > 0
          ? true
          : existing.hasUnverifiedFollowUp,
        updatedAt: now,
      };
      continue;
    }

    if (revertedToOriginal) continue;

    const created = {
      id,
      kind: 'style',
      projectId: state.projectId,
      sceneId: page.sceneId,
      sceneTitle: page.sceneTitle || page.sceneId,
      route: page.route || '/',
      device: page.device ?? null,
      serviceId: page.serviceId ?? null,
      selector: element.selector,
      tag: element.tag || '',
      elementText: element.text || '',
      elementKey: element.selector,
      prop: change.prop,
      label: change.label ?? change.prop,
      before: change.before,
      after: change.after,
      token: change.token ?? null,
      note: note || '',
      ...(scopeMode !== undefined && { scopeMode }),
      ...(ruleSelector !== undefined && { ruleSelector }),
      ...(fallbackSignature !== undefined && { fallbackSignature }),
      ...(affectedCount !== undefined && { affectedCount }),
      ...(affectedScenes !== undefined && { affectedScenes }),
      replies: [],
      status: CHANGE_STATUS.PENDING,
      legacyResolved: false,
      revision: 1,
      deliveredRevision: 0,
      deliveredReplyCount: 0,
      hasUnverifiedFollowUp: false,
      activeBatchId: null,
      createdAt: now,
      updatedAt: now,
    };
    nextItems.push(created);
  }

  return { ...state, items: nextItems };
}

/**
 * 将画布评论线程同步进统一修改单：
 * - 一条评论线程只算 1 项，后续连续回复不增加计数；
 * - 旧 status === 'resolved' 保留在 legacyResolved 中，不擅自等同于人工 verified，也不自动误发。
 */
export function syncAnnotationsIntoSheet(state, annotations = [], {
  sceneLookup = new Map(),
  now = new Date().toISOString(),
} = {}) {
  const existingById = new Map(state.items.map(item => [item.id, item]));
  const nonCommentItems = state.items.filter(item => item.kind !== 'comment');
  const nextComments = [];

  for (const note of annotations) {
    if (!note?.id || note.status === 'orphaned') continue;
    const id = commentItemKey(note.id);
    const existing = existingById.get(id);
    const board = sceneLookup instanceof Map ? sceneLookup.get(note.scene) : sceneLookup?.[note.scene];
    const replies = Array.isArray(note['x-replies']) ? note['x-replies'] : [];
    const attachments = Array.isArray(note['x-attachments']) ? note['x-attachments'] : [];
    const explicitlyVerified = note.verificationStatus === 'verified' || note['x-verified'] === true;
    const legacyResolved = !explicitlyVerified && note.status === 'resolved';

    const previousRepliesCount = existing?.replies?.length ?? 0;
    const deliveredReplies = existing?.deliveredReplyCount ?? 0;
    const textChanged = existing ? existing.text !== note.text : false;
    const repliesAdded = replies.length > previousRepliesCount;
    const hasNewFollowUp = existing
      ? ((existing.deliveredRevision ?? 0) > 0 && (replies.length > deliveredReplies || textChanged))
      : false;

    let status = existing?.status ?? CHANGE_STATUS.PENDING;
    if (explicitlyVerified) {
      status = CHANGE_STATUS.VERIFIED;
    } else if (existing && hasNewFollowUp && status === CHANGE_STATUS.VERIFIED) {
      status = CHANGE_STATUS.PENDING;
    }

    const revision = existing
      ? (textChanged || repliesAdded ? (existing.revision ?? 1) + 1 : (existing.revision ?? 1))
      : 1;

    nextComments.push({
      id,
      kind: 'comment',
      annotationId: note.id,
      projectId: state.projectId,
      sceneId: note.scene,
      sceneTitle: board?.title ?? note.sceneTitle ?? existing?.sceneTitle ?? note.scene,
      route: note.route ?? board?.route ?? existing?.route ?? '/',
      device: note.device ?? existing?.device ?? null,
      serviceId: board?.serviceId ?? existing?.serviceId ?? null,
      selector: note['x-anchor']?.selector ?? existing?.selector ?? '',
      elementText: note['x-anchor']?.text ?? existing?.elementText ?? '页面标注',
      elementKey: note['x-anchor']?.selector || note['x-anchor']?.text || `point:${note.id}`,
      point: note.point ?? existing?.point ?? null,
      anchor: note['x-anchor'] ?? existing?.anchor ?? null,
      text: note.text,
      author: note.author && note.author !== '未署名' ? note.author : '',
      authorAvatar: note['x-author-avatar'] ?? existing?.authorAvatar ?? null,
      attachments,
      replies,
      status,
      legacyStatus: note.status ?? 'open',
      legacyResolved,
      revision,
      deliveredRevision: existing?.deliveredRevision ?? 0,
      deliveredReplyCount: existing?.deliveredReplyCount ?? 0,
      hasUnverifiedFollowUp: hasNewFollowUp || Boolean(existing?.hasUnverifiedFollowUp),
      activeBatchId: existing?.activeBatchId ?? null,
      agentSummary: existing?.agentSummary ?? '',
      createdAt: note.createdAt ?? existing?.createdAt ?? now,
      updatedAt: repliesAdded || textChanged ? now : (existing?.updatedAt ?? note.createdAt ?? now),
      verifiedAt: explicitlyVerified ? (existing?.verifiedAt ?? now) : null,
    });
  }

  return { ...state, items: [...nonCommentItems, ...nextComments] };
}

/**
 * 统一扩展入口：支持未来新增变更类型按同一套归并、计数、交付与验收机制运转。
 */
export function upsertChangeItem(state, entry, { now = new Date().toISOString() } = {}) {
  if (!entry?.id || !entry?.sceneId) {
    throw new Error('变更条目缺少 id 或 sceneId');
  }
  const index = state.items.findIndex(item => item.id === entry.id);
  const existing = index >= 0 ? state.items[index] : null;
  const nextItems = [...state.items];

  const merged = {
    ...(existing ?? {}),
    ...entry,
    kind: entry.kind ?? existing?.kind ?? 'custom',
    projectId: state.projectId,
    elementKey: entry.elementKey || entry.selector || entry.elementText || entry.id,
    replies: entry.replies ?? existing?.replies ?? [],
    status: existing?.status === CHANGE_STATUS.VERIFIED && !entry.reopen
      ? CHANGE_STATUS.VERIFIED
      : (entry.status ?? existing?.status ?? CHANGE_STATUS.PENDING),
    legacyResolved: Boolean(entry.legacyResolved ?? existing?.legacyResolved),
    revision: existing ? (existing.revision ?? 1) + 1 : 1,
    deliveredRevision: existing?.deliveredRevision ?? 0,
    deliveredReplyCount: existing?.deliveredReplyCount ?? 0,
    hasUnverifiedFollowUp: existing && (existing.deliveredRevision ?? 0) > 0
      ? true
      : Boolean(existing?.hasUnverifiedFollowUp),
    createdAt: existing?.createdAt ?? entry.createdAt ?? now,
    updatedAt: now,
  };

  if (index >= 0) nextItems[index] = merged;
  else nextItems.push(merged);
  return { ...state, items: nextItems };
}

/**
 * 沿原条目补充回复（不新增条目，不自动派工）。
 */
export function addSheetFollowUpReply(state, itemId, reply, { now = new Date().toISOString() } = {}) {
  const text = String(reply?.text ?? '').trim();
  const attachments = Array.isArray(reply?.attachments) ? reply.attachments : [];
  if (!text && !attachments.length) return state;

  let changed = false;
  const items = state.items.map(item => {
    if (item.id !== itemId || item.status === CHANGE_STATUS.VERIFIED) return item;
    changed = true;
    const nextReplies = [
      ...(item.replies ?? []),
      {
        id: reply.id || `r-${Math.random().toString(16).slice(2, 10)}`,
        text,
        author: reply.author || '我',
        ...(reply.authorAvatar ? { 'x-author-avatar': reply.authorAvatar } : {}),
        ...(attachments.length ? { 'x-attachments': attachments } : {}),
        createdAt: reply.createdAt || now,
      },
    ];
    return {
      ...item,
      replies: nextReplies,
      legacyResolved: false,
      revision: (item.revision ?? 1) + 1,
      hasUnverifiedFollowUp: true,
      updatedAt: now,
    };
  });

  return changed ? { ...state, items } : state;
}

export function resolveTargetBinding(bindings, { projectId, serviceId = null, sceneId = null } = {}) {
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
export function selectDeliverableItems(state) {
  const rawItems = Array.isArray(state) ? state : (state?.items ?? []);
  const openItems = rawItems.filter(item =>
    isOpenChangeItem(item)
    && item.anchorState !== 'orphaned'
    && item.anchorState !== 'missing');
  const hasPriorDelivery = openItems.some(item => (item.deliveredRevision ?? 0) > 0);
  if (!hasPriorDelivery) {
    return openItems.filter(item => {
      const rev = item.revision ?? 1;
      const pendingRev = item.pendingDeliveredRevision ?? 0;
      if (item.activeBatchId && pendingRev >= rev && !item.hasUnverifiedFollowUp) return false;
      return item.status === CHANGE_STATUS.PENDING;
    });
  }
  return openItems.filter(item => {
    const rev = item.revision ?? 1;
    const pendingRev = item.pendingDeliveredRevision ?? 0;
    const deliveredRev = item.deliveredRevision ?? 0;
    if (item.activeBatchId && pendingRev >= rev && !item.hasUnverifiedFollowUp) return false;
    return item.status === CHANGE_STATUS.PENDING
      || item.hasUnverifiedFollowUp
      || (rev > deliveredRev && rev > pendingRev);
  });
}

export function buildAgentDeliveryPayload(state, { batchId, generatedAt = new Date().toISOString() } = {}) {
  const deliverable = selectDeliverableItems(state);
  return {
    schema: 'miyoo-change-batch/1',
    projectId: state.projectId,
    batchId,
    generatedAt,
    items: deliverable.map(item => ({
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
            attachments: (item.attachments ?? []).map(att => ({
              id: att.id,
              kind: att.kind,
              name: att.name,
            })),
            replies: (item.replies ?? []).map(reply => ({
              id: reply.id,
              author: reply.author,
              text: reply.text,
              createdAt: reply.createdAt,
              attachments: (reply['x-attachments'] ?? []).map(att => ({
                id: att.id,
                kind: att.kind,
                name: att.name,
              })),
            })),
          }),
    })),
  };
}

export function beginAgentDelivery(state, {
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
  const targetIds = new Set(deliverable.map(item => item.id));

  const nextItems = state.items.map(item => (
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

export function completeAgentDeliveryAttempt(state, {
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
    const rolledBack = state.items.map(item => {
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

export function applyAgentAck(state, {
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
  const items = state.items.map(item => {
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

export function applyAgentReport(state, {
  projectId,
  batchId,
  agentId,
  results = [],
  now = new Date().toISOString(),
} = {}) {
  if (projectId && projectId !== state.projectId) {
    return { ok: false, reason: 'project_mismatch', ignored: results.map(r => r.id), state };
  }

  const byId = new Map(results.map(entry => [entry.id, entry]));
  const applied = [];
  const ignored = [];

  const items = state.items.map(item => {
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

/**
 * 按画板成组。同一画板在不同页面各有样式草稿时，样式按完整路由各自成组，
 * 评论等其他条目挂到路由相同的一组，没有对应路由时挂到该画板第一个样式页面。
 */
export function groupChangeItems(items = []) {
  const styleRoutes = new Map();
  for (const item of items) {
    if (item.kind !== 'style') continue;
    if (!styleRoutes.has(item.sceneId)) styleRoutes.set(item.sceneId, []);
    const routes = styleRoutes.get(item.sceneId);
    if (!routes.includes(itemRoute(item.route))) routes.push(itemRoute(item.route));
  }
  const groupKey = item => {
    const routes = styleRoutes.get(item.sceneId);
    if (!routes || routes.length < 2) return JSON.stringify([item.sceneId]);
    const route = routes.includes(itemRoute(item.route)) ? itemRoute(item.route) : routes[0];
    return JSON.stringify([item.sceneId, route]);
  };
  const pageMap = new Map();
  for (const item of items) {
    const key = groupKey(item);
    if (!pageMap.has(key)) {
      pageMap.set(key, {
        sceneId: item.sceneId,
        sceneTitle: item.sceneTitle || item.sceneId,
        route: itemRoute(item.route),
        device: item.device ?? null,
        serviceId: item.serviceId ?? null,
        elementsMap: new Map(),
      });
    }
    const page = pageMap.get(key);
    // 页面路由以样式草稿为准，评论的路由是画板入口，可能与实际预览页不同。
    if (item.kind === 'style' && !page.styleRoute) {
      page.styleRoute = true;
      page.route = itemRoute(item.route);
      page.device = item.device ?? page.device;
      page.serviceId = item.serviceId ?? page.serviceId;
    }
    const selector = item.selector || item.anchor?.target?.css || '';
    const elKey = selector || item.elementKey || item.id;
    if (!page.elementsMap.has(elKey)) {
      page.elementsMap.set(elKey, {
        elementKey: elKey,
        selector,
        tag: item.tag || '',
        elementText: item.elementText || '页面标注',
        items: [],
      });
    }
    page.elementsMap.get(elKey).items.push(item);
  }

  return [...pageMap.values()].map(({ elementsMap, styleRoute, ...page }) => ({
    ...page,
    elements: [...elementsMap.values()],
  }));
}

export function nextUnverifiedItemId(items, currentId) {
  const open = items.filter(isOpenChangeItem);
  if (!open.length) return null;
  const idx = open.findIndex(item => item.id === currentId);
  if (idx >= 0 && idx + 1 < open.length) return open[idx + 1].id;
  return open[0].id;
}

export function reopenLegacyItem(state, itemId, { now = new Date().toISOString() } = {}) {
  const items = state.items.map(item => (
    item.id === itemId
      ? {
          ...item,
          legacyResolved: false,
          status: CHANGE_STATUS.PENDING,
          revision: (item.revision ?? 1) + 1,
          updatedAt: now,
        }
      : item
  ));
  return { ...state, items };
}

export function markItemVerified(state, itemId, { now = new Date().toISOString() } = {}) {
  const nextFocus = nextUnverifiedItemId(
    state.items.filter(item => item.id !== itemId),
    itemId,
  );
  const items = state.items.map(item => (
    item.id === itemId
      ? {
          ...item,
          status: CHANGE_STATUS.VERIFIED,
          legacyResolved: false,
          hasUnverifiedFollowUp: false,
          verifiedAt: now,
          updatedAt: now,
        }
      : item
  ));
  return {
    state: { ...state, items, selectedItemId: nextFocus },
    nextItemId: nextFocus,
  };
}

export function deriveSheetSummary(state) {
  const items = state?.items ?? [];
  const activeItems = items.filter(item =>
    !item.legacyResolved
    && !item.removedFromSource
    && !(item.anchorState === 'orphaned' && item.status === CHANGE_STATUS.PENDING));
  const legacyItems = items.filter(item =>
    item.legacyResolved && !item.removedFromSource && item.status !== CHANGE_STATUS.VERIFIED);
  const openItems = activeItems.filter(item => item.status !== CHANGE_STATUS.VERIFIED);
  const verifiedItems = activeItems.filter(item => item.status === CHANGE_STATUS.VERIFIED);

  const counts = {
    total: activeItems.length,
    remaining: openItems.length,
    pending: 0,
    notified: 0,
    acked: 0,
    done: 0,
    verified: verifiedItems.length,
    legacy: legacyItems.length,
    orphaned: items.filter(item => item.anchorState === 'orphaned' && !item.removedFromSource).length,
    missing: items.filter(item => item.anchorState === 'missing' && !item.removedFromSource).length,
    removed: items.filter(item => item.removedFromSource === true).length,
  };

  for (const item of openItems) {
    if (item.status === CHANGE_STATUS.PENDING) counts.pending += 1;
    else if (item.status === CHANGE_STATUS.NOTIFIED) counts.notified += 1;
    else if (item.status === CHANGE_STATUS.ACKED) counts.acked += 1;
    else if (item.status === CHANGE_STATUS.DONE || item.status === CHANGE_STATUS.REPLIED) counts.done += 1;
  }

  const batchesById = Array.isArray(state?.batches)
    ? new Map(state.batches.map(batch => [batch.batchId, batch]))
    : null;
  const unifiedCounts = {
    pending: 0,
    queued: 0,
    processing: 0,
    awaiting_verify: 0,
    verified: verifiedItems.length,
  };
  for (const item of openItems) {
    const unified = item.unifiedState ?? resolveUnifiedChangeItemState(item, { batchesById }).unifiedState;
    if (unified === UNIFIED_CHANGE_STATE.QUEUED) unifiedCounts.queued += 1;
    else if (unified === UNIFIED_CHANGE_STATE.PROCESSING) unifiedCounts.processing += 1;
    else if (unified === UNIFIED_CHANGE_STATE.AWAITING_VERIFY) unifiedCounts.awaiting_verify += 1;
    else unifiedCounts.pending += 1;
  }

  const deliverable = selectDeliverableItems(state);
  const hasDeliveredUnverified = openItems.some(item => (item.deliveredRevision ?? 0) > 0);
  const hasReworkDelta = hasDeliveredUnverified && deliverable.length > 0;
  const latestBatch = state?.latestBatch ?? state?.serverSummary?.latestBatch ?? pickEffectiveLatestBatch(state?.batches ?? []) ?? null;
  const unconfirmedBatch = latestBatch?.status === 'unconfirmed' ? latestBatch : null;
  const failedBatch = latestBatch?.status === 'delivery_failed' ? latestBatch : null;
  const delivery = state?.delivery ?? {};

  let primaryAction = 'none';
  if (activeItems.length > 0 && counts.remaining === 0) {
    primaryAction = 'all_verified';
  } else if (unconfirmedBatch) {
    primaryAction = 'unconfirmed_batch';
  } else if (hasReworkDelta) {
    primaryAction = 'notify_rework';
  } else if (deliverable.length > 0) {
    primaryAction = 'notify_agent';
  } else if (counts.done > 0) {
    primaryAction = 'refresh_verify';
  } else if (delivery.inFlight || counts.notified > 0 || counts.acked > 0) {
    primaryAction = 'waiting_agent';
  }

  return {
    ...counts,
    unifiedCounts,
    deliverableCount: deliverable.length,
    hasReworkDelta,
    shouldShowEntryPill: counts.remaining > 0,
    canVerifyItems: openItems.some(canVerifyItem),
    latestBatch,
    unconfirmedBatch,
    failedBatch,
    primaryAction,
  };
}

function pickEffectiveLatestBatch(batches = []) {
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

export function hydrateServerChangeSheet(payload, local = {}) {
  const data = payload?.data ?? {};
  const batches = Array.isArray(data.batches) ? data.batches : [];
  const batchesById = new Map(batches.map(batch => [batch.batchId, batch]));
  const lastBatchByItemId = new Map();
  for (const batch of batches) {
    if (!batch || batch.status === 'delivery_failed' || batch.status === 'superseded') continue;
    for (const fi of batch.frozenItems ?? []) {
      if (fi?.id) lastBatchByItemId.set(fi.id, batch);
    }
  }
  const rawItems = Array.isArray(data.items) ? data.items : [];
  const items = rawItems.map(item => ({
    ...item,
    ...resolveUnifiedChangeItemState(item, { batchesById, lastBatchByItemId, agentsById: local.agentsById ?? null }),
  }));
  const latestBatch = payload?.summary?.latestBatch ?? pickEffectiveLatestBatch(batches) ?? null;
  const inFlight = Boolean(local.inFlight) || latestBatch?.status === 'preparing' || latestBatch?.status === 'sending';
  const localError = typeof local.error === 'string' && local.error.trim() ? local.error.trim() : '';

  let phase = DELIVERY_PHASE.IDLE;
  let message = '';
  if (inFlight) {
    phase = DELIVERY_PHASE.NOTIFYING;
    message = '正在通过宿主通知 Agent 修改…';
  } else if (localError) {
    phase = DELIVERY_PHASE.ERROR;
    message = localError;
  } else if (latestBatch?.status === 'delivery_failed') {
    phase = DELIVERY_PHASE.ERROR;
    message = latestBatch.errorMessage || '通知未能发出，原修改单已保留';
  } else if (latestBatch?.status === 'unconfirmed') {
    phase = DELIVERY_PHASE.UNCONFIRMED;
    message = latestBatch.errorMessage || '消息已发出，但暂未收到确认回执';
  } else if (latestBatch?.status === 'notified') {
    phase = DELIVERY_PHASE.NOTIFIED;
    message = `已派发给 ${latestBatch.agentLabel || latestBatch.agentId || 'Agent'}，等待接单…`;
  } else if (latestBatch?.status === 'acked') {
    phase = DELIVERY_PHASE.ACKED;
    message = `${latestBatch.agentLabel || latestBatch.agentId || 'Agent'} 已接单修改中…`;
  } else if (latestBatch?.status === 'done') {
    phase = DELIVERY_PHASE.DONE;
    message = '';
  }

  return {
    schema: data.schema || 'miyoo-unified-change-sheet/1',
    projectId: payload?.projectId ?? data.projectId ?? local.projectId ?? 'default',
    etag: payload?.etag ?? null,
    selectedItemId: local.selectedItemId ?? data.selectedItemId ?? null,
    items,
    batches,
    latestBatch,
    serverSummary: payload?.summary ?? null,
    bindingSummary: payload?.bindingSummary ?? null,
    boardOwners: payload?.boardOwners ?? null,
    delivery: {
      phase,
      inFlight,
      batchId: latestBatch?.batchId ?? null,
      requestId: null,
      agentId: latestBatch?.agentId ?? null,
      agentLabel: latestBatch?.agentLabel ?? null,
      reason: latestBatch?.errorReason ?? null,
      message,
      updatedAt: latestBatch?.updatedAt ?? null,
    },
  };
}

/**
 * 刷新当前页并验收前分离「待验证真实状态」与「未发送本地新草稿」，
 * 确保验收时不会被本地预览草稿样式覆盖真实修改结果，且保留同单、选中项与视口滚动位置。
 */
export function buildRefreshAcceptanceSnapshot(state, {
  sceneId,
  viewport = null,
  scroll = null,
} = {}) {
  const unsentDraftItems = state.items.filter(item =>
    item.sceneId === sceneId
    && item.status === CHANGE_STATUS.PENDING
    && (item.deliveredRevision ?? 0) === 0);

  return {
    sceneId,
    projectId: state.projectId,
    selectedItemId: state.selectedItemId,
    viewport,
    scroll,
    preserveSheet: true,
    // 仅清理当前页已交付待验元素的本地临时草稿样式，保留未发送新草稿记录待后续独立重放。
    suppressDraftOverlayForDelivered: true,
    unsentDraftIds: unsentDraftItems.map(item => item.id),
    // 画布按 路由 + 选择器 + 属性 匹配本地草稿，避免多页面共用同一 id 时误保留。
    unsentDrafts: unsentDraftItems
      .filter(item => item.kind === 'style')
      .map(item => ({ sceneId: item.sceneId, route: itemRoute(item.route), selector: item.selector, prop: item.prop })),
  };
}
