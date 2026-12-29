// @ts-check
import { formatConflictMessage } from './footprint.mjs';
import { pruneDeliveredStyleCommands } from './style-commands.mjs';

/**
 * 投递边界一刀切判定：
 * 只要评论曾经被派发给 Agent、处于活跃批次或状态不再是 pending，就绝不允许通过 ⌘Z 回退。
 * @param {any} sheetItem
 */
export function isCommentDelivered(sheetItem) {
  return Boolean(
    (sheetItem?.deliveredRevision ?? 0) > 0
    || sheetItem?.activeBatchId
    || (sheetItem && sheetItem.status !== 'pending'),
  );
}

/** @param {any} entry */
export function collectAnnotationMediaIds(entry) {
  /** @type {Set<string>} */
  const ids = new Set();
  if (!entry || typeof entry !== 'object') return [];
  for (const att of entry['x-attachments'] ?? []) {
    if (typeof att?.id === 'string' && att.id) ids.add(att.id);
  }
  for (const reply of entry['x-replies'] ?? []) {
    for (const att of reply?.['x-attachments'] ?? []) {
      if (typeof att?.id === 'string' && att.id) ids.add(att.id);
    }
  }
  return [...ids];
}

/** @param {any} snapshot @param {string} id */
function findAnnotation(snapshot, id) {
  const items = snapshot?.data?.annotations?.items ?? [];
  const index = items.findIndex((/** @type {any} */ item) => item?.id === id);
  return { item: index >= 0 ? items[index] : null, index };
}

/** @param {any} note @param {string} replyId */
function findReply(note, replyId) {
  const replies = Array.isArray(note?.['x-replies']) ? note['x-replies'] : [];
  const index = replies.findIndex((/** @type {any} */ reply) => reply?.id === replyId);
  return { reply: index >= 0 ? replies[index] : null, index };
}

/** @param {{ snapshot: any, patchDocument: any, body: any, label: string }} params */
async function patchAnnotations({ snapshot, patchDocument, body, label }) {
  const etag = snapshot?.etags?.annotations ?? snapshot?.data?.etags?.annotations ?? null;
  let res = await patchDocument('annotations', body, etag);
  if (res?.status === 409 && res.etag) {
    res = await patchDocument('annotations', body, res.etag);
  }
  if (!res?.ok) {
    return {
      ok: false,
      conflict: res?.status === 422 || res?.status === 403,
      reason: res?.status === 403 ? 'forbidden' : 'write',
      result: res,
      message: res?.diagnostics?.[0]?.message || `${label}失败，请重试。`,
    };
  }
  return { ok: true, result: res };
}

/** @param {string} annotationId @param {((id: string) => any) | undefined} getSheetItem @param {string} label */
function checkUndelivered(annotationId, getSheetItem, label) {
  const sheetItem = getSheetItem?.(annotationId);
  if (isCommentDelivered(sheetItem)) {
    return {
      ok: false,
      conflict: true,
      label,
      message: formatConflictMessage(label, '该评论已派发给 Agent，不可撤销'),
    };
  }
  return { ok: true };
}

/** @param {{ item: any, index?: number, sceneScopeId?: string | null, patchDocument: any, getSheetItem?: (id: string) => any }} params */
export function createCommentAddCommand({ item, index = 0, sceneScopeId = null, patchDocument, getSheetItem }) {
  const savedItem = structuredClone(item);
  const label = '新建评论';
  return {
    domain: 'comment',
    kind: 'commentAdd',
    annotationId: savedItem.id,
    sceneScopeId,
    focusTarget: savedItem.scene ? { boardIds: [savedItem.scene] } : null,
    mediaIds: collectAnnotationMediaIds(savedItem),
    label,
    /** @param {any} snapshot @param {{ redo: boolean }} ctx */
    validate(snapshot, { redo }) {
      const gate = checkUndelivered(savedItem.id, getSheetItem, label);
      if (!gate.ok) return gate;
      const { item: current } = findAnnotation(snapshot, savedItem.id);
      if (redo) {
        if (current) return { ok: false, conflict: true, label, message: formatConflictMessage(label, '评论已存在') };
        return { ok: true };
      }
      if (!current || current.text !== savedItem.text) {
        return { ok: false, conflict: true, label, message: formatConflictMessage(label, '评论已被修改或删除') };
      }
      return { ok: true };
    },
    undo: (/** @type {{ snapshot: any }} */ { snapshot }) => patchAnnotations({ snapshot, patchDocument, body: { op: 'delete', id: savedItem.id }, label }),
    redo: (/** @type {{ snapshot: any }} */ { snapshot }) => patchAnnotations({ snapshot, patchDocument, body: { op: 'restore', item: savedItem, index }, label }),
  };
}

/** @param {{ id: string, sceneId?: string | null, beforeText: string, afterText: string, sceneScopeId?: string | null, patchDocument: any, getSheetItem?: (id: string) => any }} params */
export function createCommentUpdateTextCommand({ id, sceneId = null, beforeText, afterText, sceneScopeId = null, patchDocument, getSheetItem }) {
  const label = '修改评论内容';
  return {
    domain: 'comment',
    kind: 'commentUpdateText',
    annotationId: id,
    sceneScopeId,
    focusTarget: sceneId ? { boardIds: [sceneId] } : null,
    label,
    /** @param {any} snapshot @param {{ redo: boolean }} ctx */
    validate(snapshot, { redo }) {
      const gate = checkUndelivered(id, getSheetItem, label);
      if (!gate.ok) return gate;
      const { item: current } = findAnnotation(snapshot, id);
      const expected = redo ? beforeText : afterText;
      if (!current || current.text !== expected) {
        return { ok: false, conflict: true, label, message: formatConflictMessage(label, '评论正文已变化') };
      }
      return { ok: true };
    },
    undo: (/** @type {{ snapshot: any }} */ { snapshot }) => patchAnnotations({ snapshot, patchDocument, body: { op: 'update', id, changes: { text: beforeText } }, label }),
    redo: (/** @type {{ snapshot: any }} */ { snapshot }) => patchAnnotations({ snapshot, patchDocument, body: { op: 'update', id, changes: { text: afterText } }, label }),
  };
}

/** @param {{ id: string, sceneId?: string | null, beforeStatus?: string, afterStatus?: string, sceneScopeId?: string | null, patchDocument: any, getSheetItem?: (id: string) => any }} params */
export function createCommentStatusCommand({ id, sceneId = null, beforeStatus = 'open', afterStatus = 'resolved', sceneScopeId = null, patchDocument, getSheetItem }) {
  const label = '标为已解决';
  return {
    domain: 'comment',
    kind: 'commentStatus',
    annotationId: id,
    sceneScopeId,
    focusTarget: sceneId ? { boardIds: [sceneId] } : null,
    label,
    /** @param {any} snapshot @param {{ redo: boolean }} ctx */
    validate(snapshot, { redo }) {
      const gate = checkUndelivered(id, getSheetItem, label);
      if (!gate.ok) return gate;
      const { item: current } = findAnnotation(snapshot, id);
      const expected = redo ? beforeStatus : afterStatus;
      if (!current || (current.status ?? 'open') !== expected) {
        return { ok: false, conflict: true, label, message: formatConflictMessage(label, '评论状态已变化') };
      }
      return { ok: true };
    },
    undo: (/** @type {{ snapshot: any }} */ { snapshot }) => patchAnnotations({ snapshot, patchDocument, body: { op: 'update', id, changes: { status: beforeStatus } }, label }),
    redo: (/** @type {{ snapshot: any }} */ { snapshot }) => patchAnnotations({ snapshot, patchDocument, body: { op: 'update', id, changes: { status: afterStatus } }, label }),
  };
}

/** @param {{ item: any, index?: number, sceneScopeId?: string | null, patchDocument: any, getSheetItem?: (id: string) => any }} params */
export function createCommentDeleteCommand({ item, index = 0, sceneScopeId = null, patchDocument, getSheetItem }) {
  const savedItem = structuredClone(item);
  const label = '删除评论';
  return {
    domain: 'comment',
    kind: 'commentDelete',
    annotationId: savedItem.id,
    sceneScopeId,
    focusTarget: savedItem.scene ? { boardIds: [savedItem.scene] } : null,
    mediaIds: collectAnnotationMediaIds(savedItem),
    label,
    /** @param {any} snapshot @param {{ redo: boolean }} ctx */
    validate(snapshot, { redo }) {
      const gate = checkUndelivered(savedItem.id, getSheetItem, label);
      if (!gate.ok) return gate;
      const { item: current } = findAnnotation(snapshot, savedItem.id);
      if (redo) {
        if (!current) return { ok: false, conflict: true, label, message: formatConflictMessage(label, '评论已不存在') };
        return { ok: true };
      }
      if (current) return { ok: false, conflict: true, label, message: formatConflictMessage(label, '评论已重新存在') };
      return { ok: true };
    },
    undo: (/** @type {{ snapshot: any }} */ { snapshot }) => patchAnnotations({ snapshot, patchDocument, body: { op: 'restore', item: savedItem, index }, label }),
    redo: (/** @type {{ snapshot: any }} */ { snapshot }) => patchAnnotations({ snapshot, patchDocument, body: { op: 'delete', id: savedItem.id }, label }),
  };
}

/** @param {{ annotationId: string, sceneId?: string | null, reply: any, index?: number, sceneScopeId?: string | null, patchDocument: any, getSheetItem?: (id: string) => any }} params */
export function createReplyAddCommand({ annotationId, sceneId = null, reply, index = 0, sceneScopeId = null, patchDocument, getSheetItem }) {
  const savedReply = structuredClone(reply);
  const label = '新增回复';
  return {
    domain: 'comment',
    kind: 'replyAdd',
    annotationId,
    replyId: savedReply.id,
    sceneScopeId,
    focusTarget: sceneId ? { boardIds: [sceneId] } : null,
    mediaIds: collectAnnotationMediaIds(savedReply),
    label,
    /** @param {any} snapshot @param {{ redo: boolean }} ctx */
    validate(snapshot, { redo }) {
      const gate = checkUndelivered(annotationId, getSheetItem, label);
      if (!gate.ok) return gate;
      const { item: parent } = findAnnotation(snapshot, annotationId);
      if (!parent) return { ok: false, conflict: true, label, message: formatConflictMessage(label, '所属评论已不存在') };
      const { reply: current } = findReply(parent, savedReply.id);
      if (redo) {
        if (current) return { ok: false, conflict: true, label, message: formatConflictMessage(label, '回复已存在') };
        return { ok: true };
      }
      if (!current || current.text !== savedReply.text) {
        return { ok: false, conflict: true, label, message: formatConflictMessage(label, '回复已被修改或删除') };
      }
      return { ok: true };
    },
    undo: (/** @type {{ snapshot: any }} */ { snapshot }) => patchAnnotations({ snapshot, patchDocument, body: { op: 'deleteReply', id: annotationId, replyId: savedReply.id }, label }),
    redo: (/** @type {{ snapshot: any }} */ { snapshot }) => patchAnnotations({ snapshot, patchDocument, body: { op: 'restoreReply', id: annotationId, reply: savedReply, index }, label }),
  };
}

/** @param {{ annotationId: string, sceneId?: string | null, replyId: string, beforeText: string, afterText: string, sceneScopeId?: string | null, patchDocument: any, getSheetItem?: (id: string) => any }} params */
export function createReplyEditCommand({ annotationId, sceneId = null, replyId, beforeText, afterText, sceneScopeId = null, patchDocument, getSheetItem }) {
  const label = '修改回复';
  return {
    domain: 'comment',
    kind: 'replyEdit',
    annotationId,
    replyId,
    sceneScopeId,
    focusTarget: sceneId ? { boardIds: [sceneId] } : null,
    label,
    /** @param {any} snapshot @param {{ redo: boolean }} ctx */
    validate(snapshot, { redo }) {
      const gate = checkUndelivered(annotationId, getSheetItem, label);
      if (!gate.ok) return gate;
      const { item: parent } = findAnnotation(snapshot, annotationId);
      const { reply: current } = findReply(parent, replyId);
      const expected = redo ? beforeText : afterText;
      if (!current || current.text !== expected) {
        return { ok: false, conflict: true, label, message: formatConflictMessage(label, '回复内容已变化') };
      }
      return { ok: true };
    },
    undo: (/** @type {{ snapshot: any }} */ { snapshot }) => patchAnnotations({ snapshot, patchDocument, body: { op: 'editReply', id: annotationId, replyId, text: beforeText }, label }),
    redo: (/** @type {{ snapshot: any }} */ { snapshot }) => patchAnnotations({ snapshot, patchDocument, body: { op: 'editReply', id: annotationId, replyId, text: afterText }, label }),
  };
}

/** @param {{ annotationId: string, sceneId?: string | null, reply: any, index?: number, sceneScopeId?: string | null, patchDocument: any, getSheetItem?: (id: string) => any }} params */
export function createReplyDeleteCommand({ annotationId, sceneId = null, reply, index = 0, sceneScopeId = null, patchDocument, getSheetItem }) {
  const savedReply = structuredClone(reply);
  const label = '删除回复';
  return {
    domain: 'comment',
    kind: 'replyDelete',
    annotationId,
    replyId: savedReply.id,
    sceneScopeId,
    focusTarget: sceneId ? { boardIds: [sceneId] } : null,
    mediaIds: collectAnnotationMediaIds(savedReply),
    label,
    /** @param {any} snapshot @param {{ redo: boolean }} ctx */
    validate(snapshot, { redo }) {
      const gate = checkUndelivered(annotationId, getSheetItem, label);
      if (!gate.ok) return gate;
      const { item: parent } = findAnnotation(snapshot, annotationId);
      if (!parent) return { ok: false, conflict: true, label, message: formatConflictMessage(label, '所属评论已不存在') };
      const { reply: current } = findReply(parent, savedReply.id);
      if (redo) {
        if (!current) return { ok: false, conflict: true, label, message: formatConflictMessage(label, '回复已不存在') };
        return { ok: true };
      }
      if (current) return { ok: false, conflict: true, label, message: formatConflictMessage(label, '回复已重新存在') };
      return { ok: true };
    },
    undo: (/** @type {{ snapshot: any }} */ { snapshot }) => patchAnnotations({ snapshot, patchDocument, body: { op: 'restoreReply', id: annotationId, reply: savedReply, index }, label }),
    redo: (/** @type {{ snapshot: any }} */ { snapshot }) => patchAnnotations({ snapshot, patchDocument, body: { op: 'deleteReply', id: annotationId, replyId: savedReply.id }, label }),
  };
}

/**
 * 派发修改单或直发评论时，剔除所有已派发/受影响评论的历史步骤，防止 ⌘Z 篡改 Agent 正在处理的条目。
 * @param {any} engine
 * @param {{ annotationIds?: Iterable<string> | null, getSheetItem?: ((id: string) => any) | null }} [options]
 */
export function pruneDeliveredCommentCommands(engine, { annotationIds = null, getSheetItem = null } = {}) {
  if (!engine?.pruneWhere) return [];
  const idSet = annotationIds ? new Set(annotationIds) : null;
  return engine.pruneWhere((/** @type {any} */ cmd) => {
    if (cmd?.domain !== 'comment') return false;
    if (idSet && idSet.has(cmd.annotationId)) return true;
    if (typeof getSheetItem === 'function' && isCommentDelivered(getSheetItem(cmd.annotationId))) return true;
    return false;
  });
}

/**
 * @param {any} engine
 * @param {any[]} items
 * @param {Map<string, any> | null | undefined} changeItemsByAnnotationId
 */
export function pruneDeliveredSheetCommands(engine, items, changeItemsByAnnotationId) {
  if (!engine || !items?.length) return;
  pruneDeliveredCommentCommands(engine, { getSheetItem: id => changeItemsByAnnotationId?.get(id) });
  const deliveredStyleKeys = new Set(
    items.filter(item => item.kind === 'style' && ((item.deliveredRevision ?? 0) > 0 || item.activeBatchId || item.status !== 'pending'))
      .map(item => `${item.sceneId}\0${item.route || '/'}\0${item.selector}\0${item.prop}`),
  );
  if (deliveredStyleKeys.size > 0) {
    pruneDeliveredStyleCommands(engine, {
      isStillPending: (sid, route, sel, prop) => !deliveredStyleKeys.has(`${sid}\0${route || '/'}\0${sel}\0${prop}`),
    });
  }
}

/**
 * 将一次已落盘的标注 PATCH 结果按投递边界封装为统一撤销命令（已派发条目返回 null）。
 * @param {{
 *   body: any,
 *   result: any,
 *   beforeItems?: any[],
 *   sceneScopeId?: string | null,
 *   patchDocument: any,
 *   getSheetItem?: (id: string) => any,
 * }} params
 */
export function buildAnnotationHistoryCommand({
  body,
  result,
  beforeItems = [],
  sceneScopeId = null,
  patchDocument,
  getSheetItem,
}) {
  if (!body || !result?.ok) return null;
  const afterItems = result.data?.items ?? [];
  const targetId = body.op === 'add' ? body.item?.id : body.id;
  if (!targetId || isCommentDelivered(getSheetItem?.(targetId))) return null;

  if (body.op === 'add') {
    const idx = afterItems.findIndex((/** @type {any} */ item) => item?.id === targetId);
    const saved = idx >= 0 ? afterItems[idx] : body.item;
    return createCommentAddCommand({ item: saved, index: idx >= 0 ? idx : afterItems.length, sceneScopeId, patchDocument, getSheetItem });
  }
  if (body.op === 'update' && body.changes) {
    const prev = beforeItems.find(item => item?.id === targetId);
    if (!prev) return null;
    if (Object.hasOwn(body.changes, 'text') && prev.text !== body.changes.text) {
      return createCommentUpdateTextCommand({ id: targetId, sceneId: prev.scene, beforeText: prev.text, afterText: body.changes.text, sceneScopeId, patchDocument, getSheetItem });
    }
    if (Object.hasOwn(body.changes, 'status') && (prev.status ?? 'open') !== body.changes.status) {
      return createCommentStatusCommand({ id: targetId, sceneId: prev.scene, beforeStatus: prev.status ?? 'open', afterStatus: body.changes.status, sceneScopeId, patchDocument, getSheetItem });
    }
  } else if (body.op === 'delete') {
    const idx = beforeItems.findIndex(item => item?.id === targetId);
    if (idx >= 0) {
      return createCommentDeleteCommand({ item: beforeItems[idx], index: idx, sceneScopeId, patchDocument, getSheetItem });
    }
  } else if (body.op === 'reply') {
    const afterParent = afterItems.find((/** @type {any} */ item) => item?.id === targetId);
    const replies = afterParent?.['x-replies'] ?? [];
    const idx = replies.findIndex((/** @type {any} */ r) => r?.id === body.reply?.id);
    const savedReply = idx >= 0 ? replies[idx] : body.reply;
    return createReplyAddCommand({ annotationId: targetId, sceneId: afterParent?.scene, reply: savedReply, index: idx >= 0 ? idx : replies.length, sceneScopeId, patchDocument, getSheetItem });
  } else if (body.op === 'editReply') {
    const prevParent = beforeItems.find(item => item?.id === targetId);
    const prevReply = (prevParent?.['x-replies'] ?? []).find((/** @type {any} */ r) => r?.id === body.replyId);
    if (prevReply && prevReply.text !== body.text) {
      return createReplyEditCommand({ annotationId: targetId, sceneId: prevParent?.scene, replyId: body.replyId, beforeText: prevReply.text, afterText: body.text, sceneScopeId, patchDocument, getSheetItem });
    }
  } else if (body.op === 'deleteReply') {
    const prevParent = beforeItems.find(item => item?.id === targetId);
    const replies = prevParent?.['x-replies'] ?? [];
    const idx = replies.findIndex((/** @type {any} */ r) => r?.id === body.replyId);
    if (idx >= 0) {
      return createReplyDeleteCommand({ annotationId: targetId, sceneId: prevParent?.scene, reply: replies[idx], index: idx, sceneScopeId, patchDocument, getSheetItem });
    }
  }
  return null;
}

/**
 * 将一次已落盘的标注 PATCH 结果按投递边界封装并推入统一撤销栈（已派发条目自动忽略）。
 * @param {any} params
 */
export function recordAnnotationHistory({ historyEngine, ...rest }) {
  if (!historyEngine) return;
  const cmd = buildAnnotationHistoryCommand(rest);
  if (cmd) historyEngine.push(cmd);
}
