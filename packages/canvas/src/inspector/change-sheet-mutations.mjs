// @ts-check
import {
  CHANGE_STATUS,
  commentItemKey,
  isOpenChangeItem,
  resolveStyleItemId,
} from './change-sheet-state.mjs';

/**
 * 合并同一目标、同一属性的连续样式调整：
 * - 保留最早 before 与最新 after，始终仅算 1 项；
 * - 若未发送草稿被撤销/调回原值（after === before 且无 token），自动从待改草稿中移除。
 */
export function upsertStyleChanges(/** @type {any} */ state, /** @type {any} */ {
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
export function syncAnnotationsIntoSheet(/** @type {any} */ state, /** @type {any} */ annotations = [], /** @type {any} */ {
  sceneLookup = new Map(),
  now = new Date().toISOString(),
} = {}) {
  const existingById = new Map(state.items.map((/** @type {any} */ item) => [item.id, item]));
  const nonCommentItems = state.items.filter((/** @type {any} */ item) => item.kind !== 'comment');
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
export function upsertChangeItem(/** @type {any} */ state, /** @type {any} */ entry, /** @type {any} */ { now = new Date().toISOString() } = {}) {
  if (!entry?.id || !entry?.sceneId) {
    throw new Error('变更条目缺少 id 或 sceneId');
  }
  const index = state.items.findIndex((/** @type {any} */ item) => item.id === entry.id);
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
export function addSheetFollowUpReply(/** @type {any} */ state, /** @type {any} */ itemId, /** @type {any} */ reply, /** @type {any} */ { now = new Date().toISOString() } = {}) {
  const text = String(reply?.text ?? '').trim();
  const attachments = Array.isArray(reply?.attachments) ? reply.attachments : [];
  if (!text && !attachments.length) return state;

  let changed = false;
  const items = state.items.map((/** @type {any} */ item) => {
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

export function nextUnverifiedItemId(/** @type {any} */ items, /** @type {any} */ currentId) {
  const open = items.filter(isOpenChangeItem);
  if (!open.length) return null;
  const idx = open.findIndex((/** @type {any} */ item) => item.id === currentId);
  if (idx >= 0 && idx + 1 < open.length) return open[idx + 1].id;
  return open[0].id;
}

export function markItemVerified(/** @type {any} */ state, /** @type {any} */ itemId, /** @type {any} */ { now = new Date().toISOString() } = {}) {
  const nextFocus = nextUnverifiedItemId(
    state.items.filter((/** @type {any} */ item) => item.id !== itemId),
    itemId,
  );
  const items = state.items.map((/** @type {any} */ item) => (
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
