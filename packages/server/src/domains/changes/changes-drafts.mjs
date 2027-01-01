// @ts-check
import { applyPromptDraftOperation, extractStyleAnchorFields } from './changes-prompt.mjs';
import { BATCH_STATUS, buildSceneMap, CHANGE_STATUS } from './changes-sync.mjs';
import { isPlainObject as isObject } from '../kernel/runtime-utils.mjs';

export const sceneIdPattern = /^[a-z][a-z0-9_-]{1,63}$/;
export const projectIdPattern = /^(?!xn-)[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function styleItemKey(/** @type {string} */ sceneId, /** @type {string} */ selector, /** @type {string} */ prop) {
  return `style:${sceneId}::${selector}::${prop}`;
}

const styleRoute = (/** @type {unknown} */ route) => route || '/';

/** @param {any[]} items @param {{ sceneId: string, selector: string, prop: string, route?: string, serviceId?: string | null, scopeMode?: string | null, ruleSelector?: string | null, fallbackSignature?: string | null }} opts */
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

export function buildSharedStyleGuidance(/** @type {any} */ item) {
  if (!item || (item.scopeMode !== 'rule' && item.scopeMode !== 'fallback')) return null;
  const rule = item.ruleSelector || item.fallbackSignature || '同类降级匹配';
  const count = Number.isInteger(item.affectedCount) && item.affectedCount > 0 ? item.affectedCount : 1;
  const scenes = Array.isArray(item.affectedScenes) && item.affectedScenes.length
    ? item.affectedScenes.join('、')
    : (item.sceneId || '当前画板');
  return `改共享源头（组件、样式类或设计变量，勿在元素上硬写）；命中规则：${rule}；受影响个数：${count}；涉及画板：${scenes}。若备注/说明要求只改这一个，以说明为准。`;
}

function withSharedStyleGuidance(/** @type {any} */ item) {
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

export function attachSharedStyleGuidance(/** @type {any[] | undefined | null} */ items) {
  return (items ?? []).map(withSharedStyleGuidance);
}

/** @param {any} doc @param {any} body @param {{ projectId: string, canvas?: any, now: string, reject: any }} ctx */
export function applyDraftOperation(doc, body, { projectId, canvas, now, reject }) {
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
    const styleAnchorFields = extractStyleAnchorFields(body, { boardId: sceneId, sceneId, serviceId: resolvedServiceId, route: resolvedRoute, selector, elementText: elementText ?? null, tag: tag ?? null });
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
          items.splice(/** @type {number} */ (existingIdx), 1);
          continue;
        }
        const nextNote = note !== undefined ? String(note) : (existing.note ?? '');
        const changed = existing.after !== after || existing.token !== token || (existing.note ?? '') !== nextNote;
        const nextRevision = changed ? (existing.revision ?? 1) + 1 : (existing.revision ?? 1);
        const hadDelivery = (existing.deliveredRevision ?? 0) > 0 || Boolean(existing.activeBatchId);
        const nextFollowUp = changed && hadDelivery ? true : Boolean(existing.hasUnverifiedFollowUp);
        const nextStatus = changed && [CHANGE_STATUS.VERIFIED, CHANGE_STATUS.DONE, CHANGE_STATUS.REPLIED].includes(existing.status)
          ? CHANGE_STATUS.PENDING
          : existing.status;

        items[/** @type {number} */ (existingIdx)] = {
          ...existing,
          ...styleAnchorFields,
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
          ...styleAnchorFields,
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
      const oldBatch = (doc.batches ?? []).find((/** @type {any} */ b) => b.batchId === oldBatchId);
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
        nextBatches = nextBatches.map((/** @type {any} */ b) => (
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

  const promptUpdated = applyPromptDraftOperation(doc, body, { projectId, canvas, now, reject, CHANGE_STATUS, sceneIdPattern });
  if (promptUpdated) return promptUpdated;

  reject(422, 'PATCH_INVALID', '不支持的修改单草稿操作');
}
